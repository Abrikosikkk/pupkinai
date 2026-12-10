#!/usr/bin/env python3
"""
Запуск Pupkin AI на localhost.

Использование (в папке с index67.html):
    python start.py          # порт 8000
    python start.py 5500     # другой порт

Остановить: Ctrl+C
"""
import http.server
import os
import socketserver
import sys
import threading
import webbrowser

PORT = int(sys.argv[1]) if len(sys.argv) > 1 else 8000
ROOT = os.path.dirname(os.path.abspath(__file__))


class QuietHandler(http.server.SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=ROOT, **kwargs)

    def log_message(self, fmt, *args):
        pass  # не засоряем консоль логами запросов


def main():
    socketserver.TCPServer.allow_reuse_address = True
    url = f"http://localhost:{PORT}/index67.html"
    with socketserver.TCPServer(("127.0.0.1", PORT), QuietHandler) as httpd:
        print(f"Pupkin AI запущен: {url}")
        print("Остановить сервер: Ctrl+C")
        threading.Timer(1.0, lambda: webbrowser.open(url)).start()
        try:
            httpd.serve_forever()
        except KeyboardInterrupt:
            print("\nСервер остановлен.")


if __name__ == "__main__":
    main()
