#!/usr/bin/env python3
"""
Sansara - Loja Pessoal Inteligente para PS5
Servidor local com:
- Persistência em JSON (data/catalog.json)
- Resolução automática de links (GitHub Releases API + Google Drive)
- Benchmark paralelo de links (encontra a melhor e mais rápida fonte)
- Gerenciador de downloads acelerado multi-conexão (HTTP Range) + auto-extração
- Auto-descoberta do PS5 na rede local + instalação 1-clique via FTP (porta 2121) / ELF (porta 9021)
- Tratamento automático de erros comuns do PS5 (erro FTP 226, subpastas, arquivos compactados)
"""

from __future__ import annotations

import argparse
import concurrent.futures
import ftplib
import json
import mimetypes
import os
import posixpath
import re
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.request
import zipfile
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, unquote, urlparse

BASE_DIR = Path(__file__).resolve().parent
WEB_DIR = BASE_DIR / "web"
DATA_DIR = BASE_DIR / "data"
SOURCES_DIR = DATA_DIR / "sources"
SOURCES_META_FILE = DATA_DIR / "sources.json"
DOWNLOADS_DIR = BASE_DIR / "downloads"
CATALOG_FILE = DATA_DIR / "catalog.json"
LOG_FILE = DATA_DIR / "sansara.log"

USER_AGENT = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Sansara/3.0"

DOWNLOAD_JOBS: dict[str, dict] = {}
DOWNLOAD_LOCK = threading.Lock()
LOG_LOCK = threading.Lock()
SOURCES_CACHE: list[dict] = []


def log_event(level: str, area: str, message: str) -> None:
    ts = time.strftime("%Y-%m-%d %H:%M:%S")
    line = f"[{ts}] [{level.upper()}] [{area}] {message}\n"
    with LOG_LOCK:
        try:
            DATA_DIR.mkdir(parents=True, exist_ok=True)
            with open(LOG_FILE, "a", encoding="utf-8") as fp:
                fp.write(line)
        except Exception:
            pass
    sys.stderr.write(line)


def read_logs(limit: int = 250) -> list[str]:
    if not LOG_FILE.exists():
        return []
    try:
        lines = LOG_FILE.read_text(encoding="utf-8", errors="replace").splitlines()
        return lines[-limit:]
    except Exception:
        return []


def ensure_dirs() -> None:
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    SOURCES_DIR.mkdir(parents=True, exist_ok=True)
    DOWNLOADS_DIR.mkdir(parents=True, exist_ok=True)
    if not CATALOG_FILE.exists():
        CATALOG_FILE.write_text(
            json.dumps({"items": [], "categories": []}, indent=2, ensure_ascii=False),
            encoding="utf-8",
        )


def read_catalog() -> dict:
    ensure_dirs()
    try:
        return json.loads(CATALOG_FILE.read_text(encoding="utf-8"))
    except (json.JSONDecodeError, OSError):
        return {"items": [], "categories": []}


def write_catalog(payload: dict) -> None:
    ensure_dirs()
    serialized = json.dumps(payload, indent=2, ensure_ascii=False)
    fd, tmp_path = tempfile.mkstemp(prefix="catalog_", suffix=".tmp", dir=str(DATA_DIR))
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as tmp_file:
            tmp_file.write(serialized)
        os.replace(tmp_path, CATALOG_FILE)
    except Exception:
        if os.path.exists(tmp_path):
            os.unlink(tmp_path)
        raise


def resolve_github_latest_asset(url: str) -> str:
    """Se a URL for uma página /releases do GitHub, busca o asset principal via GitHub API."""
    m = re.match(r"^https?://github\.com/([^/]+)/([^/]+)/releases/?$", url.strip(), re.IGNORECASE)
    if not m:
        return url
    owner, repo = m.group(1), m.group(2)
    api_url = f"https://api.github.com/repos/{owner}/{repo}/releases/latest"
    req = urllib.request.Request(
        api_url,
        headers={"User-Agent": USER_AGENT, "Accept": "application/vnd.github+json"},
    )
    try:
        with urllib.request.urlopen(req, timeout=8) as resp:
            data = json.loads(resp.read().decode("utf-8"))
        assets = data.get("assets") or []
        if not assets:
            return url
        # Prioridade de extensões úteis para PS5
        preferred_exts = (".ffpfsc", ".pkg", ".ffpkg", ".elf", ".bin", ".zip", ".7z")
        for ext in preferred_exts:
            for asset in assets:
                name = (asset.get("name") or "").lower()
                if name.endswith(ext) and asset.get("browser_download_url"):
                    return asset["browser_download_url"]
        return assets[0].get("browser_download_url") or url
    except Exception:
        return url


def normalize_download_url(url: str, resolve_github: bool = False) -> str:
    """Converte links comuns (Google Drive, Pixeldrain e GitHub /releases) em download direto."""
    url = url.strip()
    m = re.search(r"drive\.google\.com/file/d/([a-zA-Z0-9_-]+)", url)
    if m:
        return f"https://drive.google.com/uc?export=download&id={m.group(1)}"
    m_pd = re.search(r"pixeldrain\.com/(?:u|api/file)/([a-zA-Z0-9_-]+)", url)
    if m_pd:
        return f"https://pixeldrain.com/api/file/{m_pd.group(1)}?download"
    if resolve_github:
        return resolve_github_latest_asset(url)
    return url


DEAD_HTML_MARKERS = (
    "this content does not exist",
    "content not found",
    "file not found",
    "does not exist",
    "has been deleted",
    "has been removed",
    "no longer available",
    "link expired",
    "file was deleted",
)


def resolve_gofile_url(url: str) -> tuple[str, dict, bool, str]:
    """Resolve link do Gofile via API pública. Retorna (url_direta, headers, is_dead, reason)."""
    m = re.search(r"gofile\.io/d/([a-zA-Z0-9_-]+)", url)
    if not m:
        return url, {}, False, ""
    content_id = m.group(1)
    try:
        acc_req = urllib.request.Request(
            "https://api.gofile.io/accounts",
            data=b"{}",
            headers={"User-Agent": USER_AGENT, "Content-Type": "application/json"},
            method="POST",
        )
        with urllib.request.urlopen(acc_req, timeout=6) as r:
            acc = json.loads(r.read().decode("utf-8"))
        token = (acc.get("data") or {}).get("token")
        if not token:
            return url, {}, False, ""

        c_req = urllib.request.Request(
            f"https://api.gofile.io/contents/{content_id}?wt=4fd6sg89d7s6",
            headers={"User-Agent": USER_AGENT, "Authorization": f"Bearer {token}"},
        )
        with urllib.request.urlopen(c_req, timeout=6) as r2:
            cdata = json.loads(r2.read().decode("utf-8"))
        if cdata.get("status") != "ok":
            return url, {}, True, "Gofile: conteúdo removido ou inexistente"
        children = (cdata.get("data") or {}).get("children") or {}
        for child in children.values():
            if isinstance(child, dict) and child.get("link"):
                return child["link"], {"Cookie": f"accountToken={token}"}, False, ""
        return url, {}, True, "Gofile: pasta vazia"
    except urllib.error.HTTPError as err:
        if err.code in (404, 410):
            return url, {}, True, f"Gofile HTTP {err.code}"
        return url, {}, False, ""
    except Exception:
        return url, {}, False, ""


def resolve_mediafire_url(url: str) -> tuple[str, dict, bool, str]:
    if "mediafire.com" not in url.lower():
        return url, {}, False, ""
    try:
        req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
        with urllib.request.urlopen(req, timeout=6) as r:
            html = r.read(65536).decode("utf-8", errors="ignore")
        low = html.lower()
        if "invalid or deleted file" in low or "file removed" in low:
            return url, {}, True, "MediaFire: arquivo removido"
        m = re.search(r'href="(https://download\d*\.mediafire\.com/[^"]+)"', html)
        if m:
            return m.group(1), {}, False, ""
    except Exception:
        pass
    return url, {}, False, ""


def resolve_hoster_direct(url: str, resolve_github: bool = False) -> tuple[str, dict, bool, str]:
    """Tenta resolver links de hosters para URL direta e detecta links mortos."""
    u = normalize_download_url(url, resolve_github=resolve_github)
    if "gofile.io/d/" in u.lower():
        return resolve_gofile_url(u)
    if "mediafire.com" in u.lower():
        return resolve_mediafire_url(u)
    return u, {}, False, ""


def probe_single_url(url: str) -> dict:
    """Testa latência, status HTTP, suporte a Range, links mortos e velocidade real."""
    parsed = urlparse(url)
    if parsed.scheme not in ("http", "https"):
        return {
            "url": url,
            "ok": False,
            "status": 0,
            "latencyMs": 0,
            "speedKbps": 0,
            "resumable": False,
            "sizeBytes": 0,
            "score": 0,
            "error": "URL inválida (use http/https)",
        }

    t0 = time.perf_counter()
    test_url, extra_headers, is_dead, dead_reason = resolve_hoster_direct(url, resolve_github=False)
    if is_dead:
        return {
            "url": url,
            "ok": False,
            "status": 404,
            "latencyMs": int((time.perf_counter() - t0) * 1000),
            "speedKbps": 0,
            "resumable": False,
            "sizeBytes": 0,
            "score": 0,
            "error": dead_reason or "Arquivo removido",
        }

    req_headers = {"User-Agent": USER_AGENT, "Range": "bytes=0-262143", **extra_headers}
    req = urllib.request.Request(test_url, method="GET", headers=req_headers)
    try:
        with urllib.request.urlopen(req, timeout=7) as resp:
            latency_ms = int((time.perf_counter() - t0) * 1000)
            status = resp.status
            headers = {k.lower(): v for k, v in resp.headers.items()}
            accept_ranges = headers.get("accept-ranges", "").lower()
            content_range = headers.get("content-range", "")
            resumable = status == 206 or "bytes" in accept_ranges

            size_bytes = 0
            if "/" in content_range:
                try:
                    size_bytes = int(content_range.split("/")[-1])
                except ValueError:
                    size_bytes = 0
            elif headers.get("content-length"):
                try:
                    size_bytes = int(headers["content-length"])
                except ValueError:
                    size_bytes = 0

            t_read = time.perf_counter()
            chunk = resp.read(262144)
            read_elapsed = max(time.perf_counter() - t_read, 0.005)
            speed_kbps = round((len(chunk) / 1024.0) / read_elapsed, 1)

            content_type = headers.get("content-type", "").lower()
            is_html_page = "text/html" in content_type and not test_url.endswith("/releases")
            if is_html_page:
                preview = chunk[:16384].decode("utf-8", errors="ignore").lower()
                is_dead_html = any(marker in preview for marker in DEAD_HTML_MARKERS)
                return {
                    "url": url,
                    "finalUrl": resp.geturl(),
                    "ok": False,
                    "status": 404 if is_dead_html else status,
                    "latencyMs": latency_ms,
                    "speedKbps": 0,
                    "resumable": False,
                    "sizeBytes": 0,
                    "isDirect": False,
                    "score": 0,
                    "error": "Arquivo removido ou expirado" if is_dead_html else "Página web (não é link direto)",
                }

            score = 1000.0
            score += min(speed_kbps, 20000) * 0.25
            score -= min(latency_ms, 3000) * 0.3
            if resumable:
                score += 250
            if not is_html_page:
                score += 300

            return {
                "url": url,
                "finalUrl": resp.geturl(),
                "ok": 200 <= status < 400,
                "status": status,
                "latencyMs": latency_ms,
                "speedKbps": speed_kbps,
                "resumable": resumable,
                "sizeBytes": size_bytes,
                "isDirect": not is_html_page,
                "score": round(score, 1),
            }
    except urllib.error.HTTPError as err:
        return {
            "url": url,
            "ok": False,
            "status": err.code,
            "latencyMs": int((time.perf_counter() - t0) * 1000),
            "speedKbps": 0,
            "resumable": False,
            "sizeBytes": 0,
            "score": 0,
            "error": f"HTTP {err.code}: {err.reason}",
        }
    except Exception as exc:
        return {
            "url": url,
            "ok": False,
            "status": 0,
            "latencyMs": int((time.perf_counter() - t0) * 1000),
            "speedKbps": 0,
            "resumable": False,
            "sizeBytes": 0,
            "score": 0,
            "error": str(exc),
        }


def benchmark_urls(urls: list[str]) -> dict:
    clean_urls = [u.strip() for u in urls if isinstance(u, str) and u.strip()]
    if not clean_urls:
        return {"results": [], "bestUrl": None}

    results = []
    with concurrent.futures.ThreadPoolExecutor(max_workers=min(6, len(clean_urls))) as pool:
        future_map = {pool.submit(probe_single_url, u): u for u in clean_urls}
        for fut in concurrent.futures.as_completed(future_map):
            results.append(fut.result())

    by_url = {r["url"]: r for r in results}
    ordered = [by_url[u] for u in clean_urls if u in by_url]
    online = [r for r in ordered if r.get("ok")]
    best_url = None
    if online:
        best = max(online, key=lambda r: r.get("score", 0))
        best_url = best["url"]
        for r in ordered:
            r["best"] = r["url"] == best_url

    return {"results": ordered, "bestUrl": best_url}


def sanitize_filename(name: str) -> str:
    name = unquote(name).strip()
    name = re.sub(r'[\\/*?:"<>|]+', "_", name)
    return name or f"download_{int(time.time())}"


def infer_filename(url: str, headers: dict, custom_name: str = "") -> str:
    if custom_name:
        return sanitize_filename(custom_name)
    cd = headers.get("content-disposition", "")
    m = re.search(r'filename\*?=(?:UTF-8\'\')?"?([^";\n]+)"?', cd, re.IGNORECASE)
    if m:
        return sanitize_filename(m.group(1))
    path_name = Path(urlparse(url).path).name
    if path_name and "." in path_name:
        return sanitize_filename(path_name)
    return f"arquivo_{int(time.time())}.bin"


def try_extract_archive(filepath: Path, method: str = "auto") -> tuple[str, str]:
    """Extrai .zip, .7z ou .rar escolhendo o melhor motor e tentando fallback se falhar."""
    suffix = filepath.suffix.lower()
    target_dir = filepath.parent / filepath.stem

    if suffix == ".zip" and method in ("auto", "zipfile"):
        target_dir.mkdir(parents=True, exist_ok=True)
        with zipfile.ZipFile(filepath, "r") as zf:
            bad = zf.testzip()
            if bad:
                raise ValueError(f"Arquivo .zip corrompido em: {bad}")
            zf.extractall(target_dir)
        log_event("INFO", "EXTRACT", f"ZIP extraído com sucesso: {filepath.name}")
        return str(target_dir), ""

    if suffix in (".7z", ".rar", ".zip"):
        if method != "auto":
            tools = [method]
        elif suffix == ".rar":
            tools = ["unar", "unrar", "7z", "7za", "tar"]
        else:
            tools = ["7z", "7za", "unar", "tar"]

        last_err = ""
        for tool in tools:
            if not shutil.which(tool):
                continue
            if target_dir.exists():
                shutil.rmtree(target_dir, ignore_errors=True)
            target_dir.mkdir(parents=True, exist_ok=True)
            if tool.startswith("7z"):
                cmd = [tool, "x", "-y", f"-o{target_dir}", str(filepath)]
            elif tool == "unar":
                cmd = [tool, "-f", "-o", str(target_dir), str(filepath)]
            elif tool == "unrar":
                cmd = [tool, "x", "-o+", str(filepath), str(target_dir)]
            else:
                cmd = [tool, "-xf", str(filepath), "-C", str(target_dir)]
            proc = subprocess.run(cmd, capture_output=True, text=True)
            if proc.returncode == 0:
                root = locate_game_root(target_dir)
                check = verify_extracted_dump(root)
                if check["ok"]:
                    log_event("INFO", "EXTRACT", f"{filepath.name} extraído e validado com {tool}")
                    return str(target_dir), f"Extraído com {tool}"
                last_err = check["error"]
                log_event("WARN", "EXTRACT", f"{tool} extraiu {filepath.name} mas falhou na validação: {last_err}")
            else:
                last_err = proc.stderr.strip() or f"{tool} retornou código {proc.returncode}"
                log_event("WARN", "EXTRACT", f"Falha ao extrair {filepath.name} com {tool}: {last_err}")
        return "", last_err or f"Nenhuma ferramenta compatível para extrair {suffix} (instale 'unar' ou 'p7zip')."

    return "", ""


def locate_game_root(folder: Path, max_depth: int = 4) -> Path:
    """Encontra a pasta raiz real do jogo/app (onde está eboot.bin ou sce_sys/param.json)."""
    def _scan(cur: Path, depth: int) -> Path | None:
        if (cur / "eboot.bin").is_file() or (cur / "sce_sys" / "param.json").is_file():
            return cur
        if depth >= max_depth:
            return None
        for child in sorted(cur.iterdir()):
            if child.is_dir() and child.name != "__MACOSX" and not child.name.startswith("._"):
                found = _scan(child, depth + 1)
                if found:
                    return found
        return None

    found = _scan(folder, 0)
    return found if found else unwrap_single_subdir(folder)


def verify_extracted_dump(folder: Path) -> dict:
    """Verifica integridade de dump extraído (param.json válido, eboot.bin > 0, sem arquivos zerados)."""
    has_eboot = (folder / "eboot.bin").is_file()
    sce_sys = folder / "sce_sys"
    if has_eboot or sce_sys.is_dir():
        if has_eboot and (folder / "eboot.bin").stat().st_size == 0:
            return {"ok": False, "error": "eboot.bin está com 0 bytes (extração corrompida)."}
        param = sce_sys / "param.json"
        if not param.is_file():
            return {"ok": False, "error": "sce_sys/param.json ausente (causa CE-100005-6 / CE-107880-4)."}
        try:
            json.loads(param.read_text(encoding="utf-8"))
        except Exception:
            return {"ok": False, "error": "sce_sys/param.json inválido ou corrompido."}
        for ext in ("*.prx", "*.sprx", "*.self"):
            for f in folder.rglob(ext):
                if f.stat().st_size == 0:
                    return {"ok": False, "error": f"Arquivo {f.name} extraído com 0 bytes."}
    return {"ok": True, "root": str(folder)}


def unwrap_single_subdir(folder: Path) -> Path:
    """Se um arquivo extraído tiver apenas uma subpasta dentro, retorna essa subpasta."""
    entries = [p for p in folder.iterdir() if p.name != "__MACOSX" and not p.name.startswith("._")]
    if len(entries) == 1 and entries[0].is_dir():
        return entries[0]
    return folder


class PS5FtpClient:
    """Cliente FTP otimizado para servidores FTP do PS5 (ftpsrv / etaHEN), tratando erro 226."""

    def __init__(self, host: str, port: int = 2121, timeout: int = 20):
        self.host = host
        self.port = port
        self.timeout = timeout

    def _connect(self) -> ftplib.FTP:
        ftp = ftplib.FTP()
        ftp.connect(self.host, self.port, timeout=self.timeout)
        ftp.login()
        return ftp

    def _chmod_777(self, ftp: ftplib.FTP, remote_path: str) -> None:
        try:
            ftp.sendcmd(f"SITE CHMOD 777 {remote_path}")
        except Exception:
            pass

    def _list_dir(self, ftp: ftplib.FTP, remote_dir: str) -> list[dict]:
        lines: list[str] = []
        try:
            ftp.cwd(remote_dir)
            ftp.retrlines("LIST", lines.append)
        except ftplib.error_perm:
            return []
        out = []
        for line in lines:
            parts = line.split(None, 8)
            if len(parts) < 9 or parts[8] in (".", ".."):
                continue
            out.append({"name": parts[8], "is_dir": parts[0].startswith("d")})
        return out

    def clean_residuals(self) -> dict:
        """Remove arquivos .part/.tmp incompletos que causam erro CE-107880-4."""
        ftp = self._connect()
        removed = []
        try:
            for base in ("/data/homebrew", "/data/pkg"):
                for entry in self._list_dir(ftp, base):
                    name = entry["name"]
                    if not entry["is_dir"] and (name.endswith(".part") or name.endswith(".tmp")):
                        target = f"{base}/{name}"
                        try:
                            ftp.delete(target)
                            removed.append(target)
                        except ftplib.error_reply as exc:
                            if str(exc).startswith("226"):
                                removed.append(target)
                        except Exception:
                            pass
            return {"ok": True, "removed": removed}
        finally:
            try:
                ftp.quit()
            except Exception:
                pass

    def fix_homebrew_permissions(self) -> dict:
        """Aplica CHMOD 777 nos itens de /data/homebrew para evitar erros CE-100005-6."""
        ftp = self._connect()
        fixed = 0
        try:
            for entry in self._list_dir(ftp, "/data/homebrew"):
                target = f"/data/homebrew/{entry['name']}"
                self._chmod_777(ftp, target)
                fixed += 1
                if entry["is_dir"]:
                    for sub in self._list_dir(ftp, target):
                        self._chmod_777(ftp, f"{target}/{sub['name']}")
                        fixed += 1
            return {"ok": True, "fixed": fixed}
        finally:
            try:
                ftp.quit()
            except Exception:
                pass

    def _ensure_dir(self, ftp: ftplib.FTP, remote_dir: str) -> None:
        cur = ""
        for part in remote_dir.split("/"):
            if not part:
                continue
            cur += f"/{part}"
            try:
                ftp.mkd(cur)
                self._chmod_777(ftp, cur)
            except ftplib.error_perm:
                pass
            except ftplib.error_reply as exc:
                if not str(exc).startswith("226"):
                    pass

    def upload_file(self, local_path: Path, remote_dir: str = "/data/homebrew") -> str:
        ftp = self._connect()
        try:
            self._ensure_dir(ftp, remote_dir)
            rpath = posixpath.join(remote_dir, local_path.name)
            with open(local_path, "rb") as fp:
                try:
                    ftp.storbinary(f"STOR {rpath}", fp, blocksize=65536)
                except ftplib.error_reply as exc:
                    if not str(exc).startswith("226"):
                        raise
            self._chmod_777(ftp, rpath)
            return rpath
        finally:
            try:
                ftp.quit()
            except Exception:
                pass

    def upload_folder(self, local_folder: Path, remote_name: str = "") -> str:
        folder_name = sanitize_filename(remote_name or local_folder.name)
        remote_root = f"/data/homebrew/{folder_name}"
        ftp = self._connect()
        try:
            self._ensure_dir(ftp, remote_root)
            for root, _, files in os.walk(local_folder):
                rel = os.path.relpath(root, local_folder)
                if "__MACOSX" in rel:
                    continue
                rdir = remote_root if rel == "." else posixpath.join(remote_root, rel.replace(os.sep, "/"))
                self._ensure_dir(ftp, rdir)
                for fname in files:
                    if fname.startswith("._") or fname == ".DS_Store":
                        continue
                    lpath = Path(root) / fname
                    rpath = posixpath.join(rdir, fname)
                    for attempt in range(2):
                        try:
                            with open(lpath, "rb") as fp:
                                try:
                                    ftp.storbinary(f"STOR {rpath}", fp, blocksize=65536)
                                except ftplib.error_reply as exc:
                                    if not str(exc).startswith("226"):
                                        raise
                            self._chmod_777(ftp, rpath)
                            break
                        except Exception:
                            if attempt == 1:
                                raise
                            ftp = self._connect()
            return remote_root
        finally:
            try:
                ftp.quit()
            except Exception:
                pass


def validate_dump_folder(folder: Path) -> None:
    """Valida integridade básica de dumps de jogos PS5 antes de enviar ao console."""
    has_eboot = (folder / "eboot.bin").is_file()
    sce_sys = folder / "sce_sys"
    if has_eboot or sce_sys.is_dir():
        param = sce_sys / "param.json"
        if not param.is_file():
            raise ValueError(
                "Dump incompleto: pasta sce_sys/param.json ausente (pode causar CE-100005-6 / CE-107880-4)."
            )
        try:
            json.loads(param.read_text(encoding="utf-8"))
        except Exception:
            raise ValueError("Dump corrompido: sce_sys/param.json inválido.")


def _mirror_priority(u: str) -> int:
    low = u.lower()
    if any(k in low for k in ("github.com", "githubusercontent.com", "gofile.io", "pixeldrain.com", "mediafire.com", "drive.google.com")):
        return 0
    if re.search(r"\.(pkg|ffpkg|ffpfsc|elf|bin|zip|7z|rar)(\?|$)", low):
        return 1
    return 2


def run_download_job(
    job_id: str,
    url: str,
    custom_name: str,
    auto_extract: bool,
    ps5_ip: str = "",
    ps5_ftp_port: int = 2121,
    ps5_elf_port: int = 9021,
    install_on_ps5: bool = False,
    fallback_urls: list[str] | None = None,
) -> None:
    raw_candidates = [url] + [u for u in (fallback_urls or []) if u and u != url]
    candidates = sorted(raw_candidates, key=_mirror_priority)[:10]
    dest_path = None
    extra_headers: dict = {}
    alive_browser_urls: list[str] = []
    found_direct = False

    try:
        for idx, cand_url in enumerate(candidates):
            if DOWNLOAD_JOBS[job_id].get("cancelled"):
                return
            with DOWNLOAD_LOCK:
                DOWNLOAD_JOBS[job_id]["note"] = f"Verificando fonte {idx + 1} de {len(candidates)}..."
            target_url, extra_headers, is_dead, dead_reason = resolve_hoster_direct(cand_url, resolve_github=True)
            if is_dead:
                log_event("INFO", "DOWNLOAD", f"Ignorando link morto: {cand_url} ({dead_reason})")
                continue
            try:
                probe_req = urllib.request.Request(
                    target_url,
                    method="GET",
                    headers={"User-Agent": USER_AGENT, "Range": "bytes=0-4095", **extra_headers},
                )
                with urllib.request.urlopen(probe_req, timeout=6) as resp:
                    headers = {k.lower(): v for k, v in resp.headers.items()}
                    final_url = resp.geturl()
                    content_type = headers.get("content-type", "").lower()
                    if "text/html" in content_type:
                        preview = resp.read(16384).decode("utf-8", errors="ignore").lower()
                        if any(m in preview for m in DEAD_HTML_MARKERS):
                            log_event("INFO", "DOWNLOAD", f"Ignorando página morta: {cand_url}")
                            continue
                        alive_browser_urls.append(cand_url)
                        raise ValueError("Página HTML do hoster (não é link direto).")
                    found_direct = True
                    supports_range = resp.status == 206 or "bytes" in headers.get("accept-ranges", "").lower()
                    total_bytes = 0
                    cr = headers.get("content-range", "")
                    if "/" in cr:
                        try:
                            total_bytes = int(cr.split("/")[-1])
                        except ValueError:
                            total_bytes = 0
                    elif headers.get("content-length"):
                        try:
                            total_bytes = int(headers["content-length"])
                        except ValueError:
                            total_bytes = 0

                    filename = infer_filename(final_url, headers, custom_name)
                    dest_path = DOWNLOADS_DIR / filename
                    with DOWNLOAD_LOCK:
                        DOWNLOAD_JOBS[job_id]["note"] = ""
                    break
            except Exception as exc:
                log_event("WARN", "DOWNLOAD", f"Fonte {idx + 1} falhou ({cand_url}): {exc}")

        if not found_direct:
            with DOWNLOAD_LOCK:
                if alive_browser_urls:
                    DOWNLOAD_JOBS[job_id]["status"] = "needs_browser"
                    DOWNLOAD_JOBS[job_id]["browserUrl"] = alive_browser_urls[0]
                    DOWNLOAD_JOBS[job_id]["error"] = "Hoster exige abrir no navegador (link vivo selecionado)."
                else:
                    DOWNLOAD_JOBS[job_id]["status"] = "error"
                    DOWNLOAD_JOBS[job_id]["error"] = "Todas as fontes testadas estão offline ou foram removidas."
            return

        with DOWNLOAD_LOCK:
            job = DOWNLOAD_JOBS[job_id]
            job["filename"] = filename
            job["filepath"] = str(dest_path)
            job["totalBytes"] = total_bytes
            job["status"] = "downloading"

        start_time = time.perf_counter()

        if supports_range and total_bytes > 2 * 1024 * 1024:
            num_threads = 4
            with DOWNLOAD_LOCK:
                DOWNLOAD_JOBS[job_id]["threadsUsed"] = num_threads

            with open(dest_path, "wb") as f:
                f.truncate(total_bytes)

            chunk_size = total_bytes // num_threads
            ranges = []
            for i in range(num_threads):
                start = i * chunk_size
                end = total_bytes - 1 if i == num_threads - 1 else (start + chunk_size - 1)
                ranges.append((start, end))

            file_lock = threading.Lock()
            downloaded_counter = [0]

            def download_part(byte_start: int, byte_end: int) -> None:
                req_part = urllib.request.Request(
                    final_url,
                    headers={
                        "User-Agent": USER_AGENT,
                        "Range": f"bytes={byte_start}-{byte_end}",
                        **extra_headers,
                    },
                )
                with urllib.request.urlopen(req_part, timeout=30) as part_resp:
                    offset = byte_start
                    while True:
                        if DOWNLOAD_JOBS[job_id].get("cancelled"):
                            return
                        buf = part_resp.read(131072)
                        if not buf:
                            break
                        with file_lock:
                            with open(dest_path, "r+b") as f:
                                f.seek(offset)
                                f.write(buf)
                            offset += len(buf)
                            downloaded_counter[0] += len(buf)
                            elapsed = max(time.perf_counter() - start_time, 0.05)
                            with DOWNLOAD_LOCK:
                                DOWNLOAD_JOBS[job_id]["downloadedBytes"] = downloaded_counter[0]
                                DOWNLOAD_JOBS[job_id]["speedBps"] = int(downloaded_counter[0] / elapsed)
                                DOWNLOAD_JOBS[job_id]["percent"] = min(
                                    100, round((downloaded_counter[0] / total_bytes) * 100, 1)
                                )

            with concurrent.futures.ThreadPoolExecutor(max_workers=num_threads) as pool:
                futs = [pool.submit(download_part, s, e) for s, e in ranges]
                for fut in futs:
                    fut.result()

        else:
            with DOWNLOAD_LOCK:
                DOWNLOAD_JOBS[job_id]["threadsUsed"] = 1
            req_single = urllib.request.Request(final_url, headers={"User-Agent": USER_AGENT, **extra_headers})
            with urllib.request.urlopen(req_single, timeout=30) as resp:
                if not total_bytes and resp.headers.get("Content-Length"):
                    try:
                        total_bytes = int(resp.headers["Content-Length"])
                        with DOWNLOAD_LOCK:
                            DOWNLOAD_JOBS[job_id]["totalBytes"] = total_bytes
                    except ValueError:
                        pass
                downloaded = 0
                with open(dest_path, "wb") as f:
                    while True:
                        if DOWNLOAD_JOBS[job_id].get("cancelled"):
                            break
                        buf = resp.read(131072)
                        if not buf:
                            break
                        f.write(buf)
                        downloaded += len(buf)
                        elapsed = max(time.perf_counter() - start_time, 0.05)
                        with DOWNLOAD_LOCK:
                            DOWNLOAD_JOBS[job_id]["downloadedBytes"] = downloaded
                            DOWNLOAD_JOBS[job_id]["speedBps"] = int(downloaded / elapsed)
                            if total_bytes > 0:
                                DOWNLOAD_JOBS[job_id]["percent"] = min(
                                    100, round((downloaded / total_bytes) * 100, 1)
                                )

        if DOWNLOAD_JOBS[job_id].get("cancelled"):
            if dest_path.exists():
                dest_path.unlink(missing_ok=True)
            with DOWNLOAD_LOCK:
                DOWNLOAD_JOBS[job_id]["status"] = "cancelled"
            return

        extracted_path = ""
        extract_note = ""
        if auto_extract or install_on_ps5:
            with DOWNLOAD_LOCK:
                DOWNLOAD_JOBS[job_id]["status"] = "extracting"
            extracted_path, extract_note = try_extract_archive(dest_path)

        installed_target = ""
        if install_on_ps5:
            if not ps5_ip:
                raise ValueError("IP do PS5 não informado para instalação automática.")
            with DOWNLOAD_LOCK:
                DOWNLOAD_JOBS[job_id]["status"] = "installing"

            suffix = dest_path.suffix.lower()
            if suffix in (".elf", ".bin"):
                data = dest_path.read_bytes()
                sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
                sock.settimeout(12.0)
                try:
                    sock.connect((ps5_ip, ps5_elf_port))
                    sock.sendall(data)
                finally:
                    sock.close()
                installed_target = f"Payload enviado para {ps5_ip}:{ps5_elf_port}"
            elif extracted_path:
                unwrapped = locate_game_root(Path(extracted_path))
                validate_dump_folder(unwrapped)
                ftp_client = PS5FtpClient(ps5_ip, ps5_ftp_port)
                remote_dir = ftp_client.upload_folder(unwrapped, unwrapped.name)
                installed_target = f"Instalado no PS5 em {remote_dir} (CHMOD 777)"
                log_event("INFO", "INSTALL", f"{dest_path.name} -> {installed_target}")
            else:
                ftp_client = PS5FtpClient(ps5_ip, ps5_ftp_port)
                remote_dir = "/data/pkg" if suffix in (".pkg", ".ffpkg") else "/data/homebrew"
                remote_file = ftp_client.upload_file(dest_path, remote_dir=remote_dir)
                installed_target = f"Enviado para {remote_file}"

        with DOWNLOAD_LOCK:
            job = DOWNLOAD_JOBS[job_id]
            job["status"] = "completed"
            job["percent"] = 100
            job["extractedPath"] = extracted_path
            job["installedTarget"] = installed_target
            job["note"] = extract_note

    except Exception as exc:
        log_event("ERROR", "JOB", f"Job {job_id} falhou: {exc}")
        with DOWNLOAD_LOCK:
            DOWNLOAD_JOBS[job_id]["status"] = "error"
            DOWNLOAD_JOBS[job_id]["error"] = str(exc)


def list_local_archives() -> list[dict]:
    ensure_dirs()
    out = []
    for p in sorted(DOWNLOADS_DIR.iterdir(), key=lambda x: x.stat().st_mtime, reverse=True):
        if p.is_file() and p.suffix.lower() in (".zip", ".7z", ".rar", ".pkg", ".ffpkg", ".exfat"):
            out.append({
                "name": p.name,
                "sizeBytes": p.stat().st_size,
                "ext": p.suffix.lower(),
                "extractedExists": (p.parent / p.stem).is_dir(),
            })
    return out


def re_extract_and_repair(filename: str, method: str = "auto", ps5_ip: str = "", install: bool = False) -> dict:
    target = (DOWNLOADS_DIR / sanitize_filename(filename)).resolve()
    if not str(target).startswith(str(DOWNLOADS_DIR.resolve())) or not target.is_file():
        raise ValueError("Arquivo não encontrado na pasta downloads/.")
    extracted_dir, note = try_extract_archive(target, method=method)
    if not extracted_dir:
        raise ValueError(note or "Falha ao extrair arquivo com o método escolhido.")
    root = locate_game_root(Path(extracted_dir))
    check = verify_extracted_dump(root)
    if not check["ok"]:
        raise ValueError(check["error"])
    installed_to = ""
    if install:
        if not ps5_ip:
            raise ValueError("Informe o IP do PS5 para re-enviar.")
        remote = PS5FtpClient(ps5_ip, 2121).upload_folder(root, root.name)
        installed_to = remote
    return {
        "ok": True,
        "extractedRoot": str(root),
        "note": note,
        "installedTo": installed_to,
    }


def send_logs_to_url(target_url: str, ps5_ip: str = "") -> dict:
    """Envia pacote de diagnóstico e logs para um webhook ou endpoint de suporte."""
    if not target_url.startswith("http"):
        raise ValueError("Informe uma URL http/https válida.")
    logs_tail = "\n".join(read_logs(150))
    diag = diagnose_system(ps5_ip)
    if "discord.com/api/webhooks" in target_url.lower():
        content = f"**Sansara Diagnóstico**\nIP Mac: `{diag['macIp']}` | Disco livre: `{diag['freeDiskGb']} GB` | Ferramentas: `{', '.join(diag['extractTools'])}`\n```\n{logs_tail[-1600:]}\n```"
        body = json.dumps({"content": content}).encode("utf-8")
    else:
        body = json.dumps({"app": "Sansara", "diagnose": diag, "logs": logs_tail}, ensure_ascii=False).encode("utf-8")
    req = urllib.request.Request(
        target_url,
        data=body,
        headers={"Content-Type": "application/json", "User-Agent": USER_AGENT},
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=12) as resp:
        return {"ok": 200 <= resp.status < 400, "status": resp.status}


def check_ps5_port(ip: str, port: int, timeout: float = 2.5) -> dict:
    t0 = time.perf_counter()
    sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    sock.settimeout(timeout)
    try:
        sock.connect((ip, port))
        latency = int((time.perf_counter() - t0) * 1000)
        sock.close()
        return {"ok": True, "ip": ip, "port": port, "latencyMs": latency}
    except Exception as exc:
        return {"ok": False, "ip": ip, "port": port, "error": str(exc)}


def get_lan_ip() -> str:
    try:
        sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        sock.connect(("8.8.8.8", 80))
        ip = sock.getsockname()[0]
        sock.close()
        return ip
    except Exception:
        return "127.0.0.1"


def discover_ps5_on_lan() -> dict:
    """Varre a rede local para achar automaticamente o PS5 com FTP (2121) ou ELF Loader (9021)."""
    local_ip = get_lan_ip()
    if local_ip == "127.0.0.1" or "." not in local_ip:
        return {"found": [], "subnet": ""}

    prefix = ".".join(local_ip.split(".")[:3])
    candidates = [f"{prefix}.{i}" for i in range(1, 255) if f"{prefix}.{i}" != local_ip]

    def probe_host(ip: str) -> dict | None:
        open_ports = []
        for port in (2121, 9021, 1337):
            s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
            s.settimeout(0.35)
            try:
                if s.connect_ex((ip, port)) == 0:
                    open_ports.append(port)
            finally:
                s.close()
        if open_ports:
            return {"ip": ip, "ports": open_ports}
        return None

    found = []
    with concurrent.futures.ThreadPoolExecutor(max_workers=64) as pool:
        for res in pool.map(probe_host, candidates):
            if res:
                found.append(res)

    return {"found": found, "subnet": f"{prefix}.0/24", "macIp": local_ip}


def diagnose_system(ps5_ip: str = "") -> dict:
    """Check-up completo do ambiente local e da conexão com o PS5."""
    ensure_dirs()
    usage = shutil.disk_usage(DOWNLOADS_DIR)
    free_gb = round(usage.free / (1024 ** 3), 2)
    extract_tools = [t for t in ("7z", "7za", "unar", "tar") if shutil.which(t)]

    internet_ok = False
    try:
        urllib.request.urlopen("https://api.github.com", timeout=4)
        internet_ok = True
    except Exception:
        internet_ok = False

    ps5_ftp = check_ps5_port(ps5_ip, 2121, timeout=2.0) if ps5_ip else None
    ps5_elf = check_ps5_port(ps5_ip, 9021, timeout=2.0) if ps5_ip else None

    return {
        "ok": True,
        "freeDiskGb": free_gb,
        "extractTools": extract_tools,
        "internetOk": internet_ok,
        "macIp": get_lan_ip(),
        "ps5Ip": ps5_ip,
        "ps5Ftp": ps5_ftp,
        "ps5Elf": ps5_elf,
    }


def _extract_package_mirrors(pkg: dict) -> list[dict]:
    """Extrai links/mirrors de um pacote no formato Pegasus/Orbit."""
    mirrors = []
    seen = set()
    for key in ("downloadLinks", "downloads", "mirrors", "links", "urls"):
        entries = pkg.get(key)
        if isinstance(entries, list):
            for idx, entry in enumerate(entries):
                if isinstance(entry, str) and entry.startswith("http"):
                    if entry not in seen:
                        seen.add(entry)
                        mirrors.append({"label": f"Fonte {idx + 1}", "url": entry})
                elif isinstance(entry, dict):
                    u = entry.get("url") or entry.get("link") or entry.get("href") or ""
                    if isinstance(u, str) and u.startswith("http") and u not in seen:
                        seen.add(u)
                        lbl = entry.get("label") or entry.get("name") or entry.get("provider") or f"Fonte {idx + 1}"
                        mirrors.append({"label": str(lbl), "url": u})
    for key in ("url", "downloadUrl", "pkgUrl"):
        u = pkg.get(key)
        if isinstance(u, str) and u.startswith("http") and u not in seen:
            seen.add(u)
            mirrors.append({"label": "Link Principal", "url": u})
    if not mirrors and isinstance(pkg.get("downloadSource"), str) and pkg["downloadSource"].startswith("http"):
        mirrors.append({"label": "Página da Fonte", "url": pkg["downloadSource"]})
    return mirrors


def rebuild_sources_cache() -> list[dict]:
    """Carrega em memória os pacotes dos JSONs sincronizados em data/sources/."""
    global SOURCES_CACHE
    ensure_dirs()
    items: list[dict] = []
    for json_file in sorted(SOURCES_DIR.glob("*.json")):
        try:
            data = json.loads(json_file.read_text(encoding="utf-8"))
        except Exception:
            continue
        source_name = data.get("name") or json_file.stem
        source_id = json_file.stem
        packages = data.get("packages") if isinstance(data, dict) else []
        if not isinstance(packages, list):
            continue
        for pkg in packages:
            if not isinstance(pkg, dict):
                continue
            title = pkg.get("title") or pkg.get("name") or pkg.get("titleId")
            if not title:
                continue
            mirrors = _extract_package_mirrors(pkg)
            size_bytes = pkg.get("sizeBytes") or 0
            size_str = ""
            if isinstance(size_bytes, (int, float)) and size_bytes > 0:
                if size_bytes >= 1024 ** 3:
                    size_str = f"{size_bytes / (1024 ** 3):.1f} GB"
                elif size_bytes >= 1024 ** 2:
                    size_str = f"{size_bytes / (1024 ** 2):.0f} MB"
            items.append(
                {
                    "id": f"{source_id}:{pkg.get('titleId') or len(items)}",
                    "titleId": pkg.get("titleId") or "",
                    "title": str(title),
                    "version": str(pkg.get("version") or ""),
                    "category": str(pkg.get("category") or "game"),
                    "size": size_str,
                    "description": str(pkg.get("description") or "")[:600],
                    "posterUrl": str(pkg.get("posterUrl") or pkg.get("originalPosterUrl") or ""),
                    "sourceId": source_id,
                    "sourceName": str(source_name),
                    "mirrors": mirrors,
                }
            )
    SOURCES_CACHE = items
    return items


def read_sources_meta() -> list[dict]:
    ensure_dirs()
    if SOURCES_META_FILE.exists():
        try:
            return json.loads(SOURCES_META_FILE.read_text(encoding="utf-8"))
        except Exception:
            pass
    return []


def pull_sources_from_ps5(ps5_ip: str, ftp_port: int = 2121) -> dict:
    """Conecta no PS5 via FTP, lê as fontes configuradas nas lojas e salva localmente."""
    ensure_dirs()
    if not ps5_ip:
        raise ValueError("IP do PS5 não informado.")

    ftp = ftplib.FTP()
    ftp.connect(ps5_ip, ftp_port, timeout=15)
    ftp.login()

    synced_sources: list[dict] = []
    files_pulled = 0

    try:
        # 1. Ler config.json do Pegasus DL+
        import io
        try:
            buf = io.BytesIO()
            ftp.retrbinary("RETR /data/pegasus-dl/config.json", buf.write)
            cfg = json.loads(buf.getvalue().decode("utf-8", errors="replace"))
            for src in cfg.get("sources") or []:
                if isinstance(src, dict) and src.get("name"):
                    synced_sources.append(
                        {
                            "id": src.get("managedId") or sanitize_filename(src["name"]),
                            "name": src["name"],
                            "description": src.get("description") or "",
                            "url": src.get("url") or "",
                            "enabled": bool(src.get("enabled", True)),
                            "origin": "Pegasus DL+ (PS5)",
                        }
                    )
        except Exception:
            pass

        # 2. Baixar os arquivos JSON de /data/pegasus-dl/sources/
        try:
            ftp.cwd("/data/pegasus-dl/sources")
            lines: list[str] = []
            ftp.retrlines("LIST", lines.append)
            for line in lines:
                parts = line.split(None, 8)
                if len(parts) < 9 or parts[8] in (".", "..") or parts[0].startswith("d"):
                    continue
                fname = parts[8]
                if not fname.lower().endswith(".json"):
                    continue
                local_target = SOURCES_DIR / sanitize_filename(fname)
                with open(local_target, "wb") as fp:
                    ftp.retrbinary(f"RETR /data/pegasus-dl/sources/{fname}", fp.write)
                files_pulled += 1
        except Exception:
            pass
    finally:
        try:
            ftp.quit()
        except Exception:
            pass

    items = rebuild_sources_cache()

    # Contar itens por fonte
    counts: dict[str, int] = {}
    for it in items:
        counts[it["sourceName"]] = counts.get(it["sourceName"], 0) + 1
    for src in synced_sources:
        src["itemCount"] = counts.get(src["name"], 0)
        src["syncedAt"] = time.strftime("%Y-%m-%d %H:%M:%S")

    SOURCES_META_FILE.write_text(
        json.dumps(synced_sources, indent=2, ensure_ascii=False), encoding="utf-8"
    )
    return {
        "ok": True,
        "ps5Ip": ps5_ip,
        "filesPulled": files_pulled,
        "sources": synced_sources,
        "totalItems": len(items),
    }


def refresh_sources_direct() -> dict:
    """Atualiza as fontes integradas diretamente pela internet (sem precisar do PS5 ligado)."""
    ensure_dirs()
    sources_meta = read_sources_meta()
    updated = 0
    errors: list[str] = []

    for src in sources_meta:
        url = (src.get("url") or "").strip()
        src_id = src.get("id") or sanitize_filename(src.get("name", "source"))
        if not url.startswith("http"):
            continue
        # Mapear para o mesmo nome de arquivo em data/sources/
        target_file = SOURCES_DIR / f"managed-{src_id}.json"
        if not target_file.exists():
            # Tenta achar pelo nome do arquivo na URL
            url_stem = Path(urlparse(url).path).name
            if url_stem.endswith(".json"):
                cand = SOURCES_DIR / f"managed-{url_stem}"
                if cand.exists():
                    target_file = cand
        try:
            req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
            with urllib.request.urlopen(req, timeout=20) as resp:
                raw = resp.read()
                json.loads(raw.decode("utf-8"))  # valida JSON antes de gravar
                target_file.write_bytes(raw)
                updated += 1
        except Exception as exc:
            errors.append(f"{src.get('name')}: {exc}")

    items = rebuild_sources_cache()
    counts: dict[str, int] = {}
    for it in items:
        counts[it["sourceName"]] = counts.get(it["sourceName"], 0) + 1
    for src in sources_meta:
        src["itemCount"] = counts.get(src["name"], 0)
        src["syncedAt"] = time.strftime("%Y-%m-%d %H:%M:%S")
        src["origin"] = "Integrado (Sansara)"

    SOURCES_META_FILE.write_text(
        json.dumps(sources_meta, indent=2, ensure_ascii=False), encoding="utf-8"
    )
    return {
        "ok": True,
        "updated": updated,
        "errors": errors,
        "sources": sources_meta,
        "totalItems": len(items),
    }


def _normalize_title_key(title: str) -> str:
    t = title.lower()
    t = re.sub(r"['’]s\b", "s", t)
    t = re.sub(r"[™®©:'’\-–—_.,!?()\[\]]+", " ", t)
    t = re.sub(r"\b(digital|deluxe|standard|complete|goty|game of the year|edition|ps5)\b", " ", t)
    t = re.sub(r"\s+", " ", t).strip()
    return t


def search_synced_sources(query: str = "", source_name: str = "", limit: int = 60) -> dict:
    if not SOURCES_CACHE:
        rebuild_sources_cache()
    q = query.strip().lower()
    src_filter = source_name.strip().lower()

    grouped: dict[str, dict] = {}
    tid_to_key: dict[str, str] = {}

    for it in SOURCES_CACHE:
        if src_filter and src_filter != "all" and it["sourceName"].lower() != src_filter:
            continue
        if q:
            hay = f"{it['title']} {it['titleId']} {it['sourceName']} {it['category']}".lower()
            if q not in hay:
                continue

        tid = (it.get("titleId") or "").strip().upper()
        norm_key = _normalize_title_key(it["title"])
        key = tid_to_key.get(tid, norm_key) if tid else norm_key

        if key not in grouped:
            grouped[key] = {
                "id": it["id"],
                "titleId": it["titleId"],
                "titleIds": [tid] if tid else [],
                "title": it["title"],
                "version": it["version"],
                "category": it["category"],
                "size": it.get("size", ""),
                "description": it.get("description", ""),
                "posterUrl": it["posterUrl"],
                "sourceId": it["sourceId"],
                "sourceName": it["sourceName"],
                "sources": [it["sourceName"]],
                "mirrors": [],
                "_seenUrls": set(),
            }
        if tid:
            tid_to_key[tid] = key

        entry = grouped[key]
        if tid and tid not in entry["titleIds"]:
            entry["titleIds"].append(tid)
        if it["sourceName"] not in entry["sources"]:
            entry["sources"].append(it["sourceName"])
        if not entry["posterUrl"] and it["posterUrl"]:
            entry["posterUrl"] = it["posterUrl"]
        if not entry["size"] and it.get("size"):
            entry["size"] = it["size"]
        for m in it.get("mirrors", []):
            u = m.get("url", "")
            if u and u not in entry["_seenUrls"]:
                entry["_seenUrls"].add(u)
                prefix = f"{it['sourceName']}" + (f" ({tid})" if tid else "")
                entry["mirrors"].append({"label": f"{prefix} — {m.get('label', 'Link')}", "url": u})

    items_out = []
    for entry in list(grouped.values())[:limit]:
        entry.pop("_seenUrls", None)
        entry["sourceName"] = ", ".join(entry["sources"])
        entry["titleId"] = ", ".join(entry["titleIds"][:3])
        items_out.append(entry)

    return {"items": items_out, "totalIndexed": len(SOURCES_CACHE)}


class SansaraHandler(BaseHTTPRequestHandler):
    server_version = "Sansara/3.0"

    def log_message(self, fmt: str, *args) -> None:
        sys.stderr.write(f"[Sansara] {self.address_string()} - {fmt % args}\n")

    def _send_json(self, data: dict, status: int = HTTPStatus.OK) -> None:
        body = json.dumps(data, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def _read_json_body(self) -> dict:
        length = int(self.headers.get("Content-Length", "0"))
        if length <= 0 or length > 10 * 1024 * 1024:
            raise ValueError("Tamanho de payload inválido")
        raw = self.rfile.read(length)
        return json.loads(raw.decode("utf-8"))

    def do_GET(self) -> None:
        parsed = urlparse(self.path)
        path = parsed.path

        if path == "/api/health":
            self._send_json({"ok": True, "app": "Sansara", "version": "3.0"})
            return

        if path == "/api/catalog":
            self._send_json(read_catalog())
            return

        if path == "/api/sources":
            if not SOURCES_CACHE:
                rebuild_sources_cache()
            self._send_json({"sources": read_sources_meta(), "totalIndexed": len(SOURCES_CACHE)})
            return

        if path == "/api/sources/search":
            qs = parse_qs(parsed.query)
            q = (qs.get("q") or [""])[0]
            src = (qs.get("source") or [""])[0]
            limit = min(int((qs.get("limit") or ["60"])[0]), 200)
            self._send_json(search_synced_sources(q, src, limit))
            return

        if path == "/api/download/list":
            with DOWNLOAD_LOCK:
                jobs = list(DOWNLOAD_JOBS.values())
            jobs.sort(key=lambda j: j.get("createdAt", 0), reverse=True)
            self._send_json({"jobs": jobs, "downloadsDir": str(DOWNLOADS_DIR)})
            return

        if path == "/api/logs":
            self._send_json({"lines": read_logs(250), "logFile": str(LOG_FILE)})
            return

        if path == "/api/downloads/archives":
            self._send_json({"archives": list_local_archives()})
            return

        if path == "/":
            path = "/index.html"

        rel_path = path.lstrip("/")
        target = (WEB_DIR / rel_path).resolve()

        if not str(target).startswith(str(WEB_DIR.resolve())) or not target.is_file():
            self.send_error(HTTPStatus.NOT_FOUND, "Arquivo não encontrado")
            return

        mime_type, _ = mimetypes.guess_type(str(target))
        if not mime_type:
            mime_type = "application/octet-stream"

        content = target.read_bytes()
        self.send_response(HTTPStatus.OK)
        self.send_header(
            "Content-Type",
            f"{mime_type}; charset=utf-8"
            if mime_type.startswith("text/") or mime_type == "application/javascript"
            else mime_type,
        )
        self.send_header("Content-Length", str(len(content)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(content)

    def do_PUT(self) -> None:
        parsed = urlparse(self.path)
        if parsed.path != "/api/catalog":
            self.send_error(HTTPStatus.NOT_FOUND, "Rota não encontrada")
            return
        try:
            payload = self._read_json_body()
            if not isinstance(payload, dict) or "items" not in payload:
                self._send_json({"ok": False, "error": "Formato inválido"}, HTTPStatus.BAD_REQUEST)
                return
            write_catalog(payload)
            self._send_json({"ok": True})
        except Exception as exc:
            self._send_json({"ok": False, "error": str(exc)}, HTTPStatus.BAD_REQUEST)

    def do_POST(self) -> None:
        parsed = urlparse(self.path)
        try:
            if parsed.path == "/api/check-link":
                payload = self._read_json_body()
                url = str(payload.get("url", "")).strip()
                self._send_json(probe_single_url(url))
                return

            if parsed.path == "/api/benchmark-links":
                payload = self._read_json_body()
                urls = payload.get("urls", [])
                self._send_json(benchmark_urls(urls))
                return

            if parsed.path in ("/api/download/start", "/api/ps5/install-url"):
                payload = self._read_json_body()
                url = str(payload.get("url", "")).strip()
                custom_name = str(payload.get("filename", "")).strip()
                auto_extract = bool(payload.get("autoExtract", True))
                install_on_ps5 = parsed.path == "/api/ps5/install-url" or bool(payload.get("installOnPs5", False))
                ps5_ip = str(payload.get("ps5Ip", "")).strip()
                ps5_ftp_port = int(payload.get("ftpPort", 2121))
                ps5_elf_port = int(payload.get("elfPort", 9021))
                fallback_urls = [str(u).strip() for u in (payload.get("fallbackUrls") or []) if str(u).strip()]

                if not url:
                    self._send_json({"ok": False, "error": "URL obrigatória"}, HTTPStatus.BAD_REQUEST)
                    return

                job_id = f"dl_{int(time.time() * 1000)}_{len(DOWNLOAD_JOBS) + 1}"
                with DOWNLOAD_LOCK:
                    DOWNLOAD_JOBS[job_id] = {
                        "id": job_id,
                        "url": url,
                        "filename": custom_name or "Preparando...",
                        "status": "starting",
                        "downloadedBytes": 0,
                        "totalBytes": 0,
                        "percent": 0,
                        "speedBps": 0,
                        "threadsUsed": 1,
                        "installOnPs5": install_on_ps5,
                        "createdAt": time.time(),
                        "cancelled": False,
                    }

                t = threading.Thread(
                    target=run_download_job,
                    args=(job_id, url, custom_name, auto_extract, ps5_ip, ps5_ftp_port, ps5_elf_port, install_on_ps5, fallback_urls),
                    daemon=True,
                )
                t.start()
                self._send_json({"ok": True, "jobId": job_id})
                return

            if parsed.path == "/api/download/cancel":
                payload = self._read_json_body()
                job_id = str(payload.get("jobId", ""))
                with DOWNLOAD_LOCK:
                    if job_id in DOWNLOAD_JOBS:
                        DOWNLOAD_JOBS[job_id]["cancelled"] = True
                self._send_json({"ok": True})
                return

            if parsed.path == "/api/download/open-folder":
                ensure_dirs()
                if sys.platform == "darwin":
                    subprocess.Popen(["open", str(DOWNLOADS_DIR)])
                elif sys.platform.startswith("win"):
                    os.startfile(str(DOWNLOADS_DIR))
                else:
                    subprocess.Popen(["xdg-open", str(DOWNLOADS_DIR)])
                self._send_json({"ok": True, "path": str(DOWNLOADS_DIR)})
                return

            if parsed.path == "/api/ps5/check-connection":
                payload = self._read_json_body()
                ip = str(payload.get("ip", "")).strip()
                port = int(payload.get("port", 2121))
                self._send_json(check_ps5_port(ip, port))
                return

            if parsed.path == "/api/ps5/discover":
                self._send_json(discover_ps5_on_lan())
                return

            if parsed.path == "/api/ps5/pull-sources":
                payload = self._read_json_body()
                ps5_ip = str(payload.get("ps5Ip", "")).strip()
                ftp_port = int(payload.get("ftpPort", 2121))
                self._send_json(pull_sources_from_ps5(ps5_ip, ftp_port))
                return

            if parsed.path == "/api/sources/refresh":
                self._send_json(refresh_sources_direct())
                return

            if parsed.path == "/api/ps5/clean-residuals":
                payload = self._read_json_body()
                ps5_ip = str(payload.get("ps5Ip", "")).strip()
                ftp_port = int(payload.get("ftpPort", 2121))
                self._send_json(PS5FtpClient(ps5_ip, ftp_port).clean_residuals())
                return

            if parsed.path == "/api/ps5/fix-permissions":
                payload = self._read_json_body()
                ps5_ip = str(payload.get("ps5Ip", "")).strip()
                ftp_port = int(payload.get("ftpPort", 2121))
                self._send_json(PS5FtpClient(ps5_ip, ftp_port).fix_homebrew_permissions())
                return

            if parsed.path == "/api/system/diagnose":
                payload = self._read_json_body()
                ps5_ip = str(payload.get("ps5Ip", "")).strip()
                self._send_json(diagnose_system(ps5_ip))
                return

            if parsed.path == "/api/downloads/re-extract":
                payload = self._read_json_body()
                fname = str(payload.get("filename", "")).strip()
                method = str(payload.get("method", "auto")).strip()
                ps5_ip = str(payload.get("ps5Ip", "")).strip()
                install = bool(payload.get("install", False))
                self._send_json(re_extract_and_repair(fname, method, ps5_ip, install))
                return

            if parsed.path == "/api/logs/send":
                payload = self._read_json_body()
                url = str(payload.get("targetUrl", "")).strip()
                ps5_ip = str(payload.get("ps5Ip", "")).strip()
                self._send_json(send_logs_to_url(url, ps5_ip))
                return

        except Exception as exc:
            self._send_json({"ok": False, "error": str(exc)}, HTTPStatus.BAD_REQUEST)
            return

        self.send_error(HTTPStatus.NOT_FOUND, "Rota não encontrada")


def main() -> None:
    parser = argparse.ArgumentParser(description="Sansara - Loja Pessoal PS5")
    parser.add_argument("--port", type=int, default=8555, help="Porta HTTP (padrão: 8555)")
    parser.add_argument("--lan", action="store_true", help="Permitir acesso na rede local (0.0.0.0)")
    args = parser.parse_args()

    host = "0.0.0.0" if args.lan else "127.0.0.1"
    ensure_dirs()

    server = ThreadingHTTPServer((host, args.port), SansaraHandler)
    print(f"\n🚀 Sansara v3 rodando em: http://127.0.0.1:{args.port}")
    if args.lan:
        print(f"📡 Acesso na rede local (PS5/Celular): http://{get_lan_ip()}:{args.port}")
    print(f"📁 Downloads salvos em: {DOWNLOADS_DIR}")
    print("Pressione Ctrl+C para encerrar.\n")

    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nEncerrando Sansara...")
        server.server_close()


if __name__ == "__main__":
    main()
