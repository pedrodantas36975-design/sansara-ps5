# Sansara — Biblioteca & Instalador Pessoal para PS5

**Sansara** é um aplicativo leve para **Windows e Mac** que organiza seus links de homebrew, payloads e ferramentas para PS5, testa automaticamente qual fonte está online e mais rápida, baixa com múltiplas conexões, extrai arquivos compactados e envia direto para o console pela rede (sem precisar de pendrive).

---

## Principais Recursos

- **Sem instalação complicada:** zero dependências externas (usa apenas Python 3 padrão).
- **Abre com 2 cliques:** `Sansara.bat` no Windows e `Sansara.command` no Mac.
- **Testador de Melhor Fonte:** testa vários mirrors ao mesmo tempo e mostra qual está online, com menor latência (`ms`) e maior velocidade (`MB/s`).
- **Download Acelerado & Auto-Extração:** baixa usando até 4 conexões paralelas e extrai `.zip` automaticamente (e `.7z`/`.rar` se `7z` ou `unar` estiverem instalados).
- **Proteção contra Links Falsos:** bloqueia páginas HTML disfarçadas de download antes de salvar no disco.
- **Instalação 1-Clique no PS5:** descobre o IP do seu PS5 na rede local, envia pastas para `/data/homebrew/`, `.pkg` para `/data/pkg/` e payloads `.elf`/`.bin` para a porta `9021`, tratando automaticamente o erro `226` do FTP do PS5.
- **Check-up Automático:** diagnostica internet, espaço em disco e conexão com as portas `2121` (FTP) e `9021` (ELF Loader) do PS5.

---

## Como Instalar e Usar (Passo a Passo)

### Pré-requisito
- **Python 3.9 ou superior** instalado no computador.
  - **Windows:** baixe em [python.org/downloads](https://www.python.org/downloads/) e marque a opção **"Add Python to PATH"** durante a instalação.
  - **Mac:** já vem instalado na maioria dos Macs (ou instale via [python.org](https://www.python.org/downloads/)).

### 1. Baixar o projeto
Clique em **Code → Download ZIP** no GitHub (ou clone com `git clone`) e extraia a pasta no seu computador.

### 2. Abrir a Sansara
- **No Windows:** dê dois cliques no arquivo **`Sansara.bat`**.
- **No Mac:** dê dois cliques no arquivo **`Sansara.command`**.
  *(Se o macOS bloquear na primeira vez: clique com o botão direito → **Abrir** → **Abrir**.)*

O navegador abrirá automaticamente em `http://127.0.0.1:8555`.

---

## Como Enviar para o PS5 pela Rede (Sem Pendrive)

1. Ligue o PS5 e ative o **etaHEN** ou um servidor **FTP** (porta `2121`) no console.
2. Na barra superior da Sansara, clique em **Achar** para encontrar o IP do seu PS5 automaticamente (ou digite o IP manualmente, ex.: `192.168.1.22`).
3. Escolha qualquer item do catálogo e clique em **Instalar**. A Sansara baixa, extrai e envia para o PS5 automaticamente.

---

## Dicas Rápidas

- **Pesquisar:** aperte `/` em qualquer lugar da tela para focar a busca.
- **Adicionar seus próprios links:** clique em **+ Adicionar** no canto superior direito ou use **Importar** para colar várias URLs de uma vez.
- **Fazer backup:** clique em **Backup** para baixar um arquivo `.json` com toda a sua biblioteca.
- **Abrir no celular ou navegador do PS5:** execute `python3 server.py --lan` no terminal para liberar o acesso na sua rede Wi-Fi local.
