#!/bin/bash
cd "$(dirname "$0")"
PORT=8555

lsof -ti :$PORT | xargs kill -9 2>/dev/null || true
sleep 0.3

echo "=========================================="
echo "   SANSARA - Loja Pessoal PS5"
echo "   Iniciando servidor na porta $PORT..."
echo "=========================================="
(sleep 1 && open "http://127.0.0.1:$PORT") &
python3 server.py --port "$PORT"
