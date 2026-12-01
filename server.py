"""Serves the app to this computer only and opens it in the browser.

It only hands out the files in app/. Timeline files never reach this server:
the browser reads them directly.
"""
import sys
import webbrowser
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

APP = Path(__file__).resolve().parent / "app"
PORTS = range(8765, 8785)


class Handler(SimpleHTTPRequestHandler):
    # Windows can have a wrong type for .js in its registry, which breaks JS modules.
    extensions_map = {
        **SimpleHTTPRequestHandler.extensions_map,
        ".js": "text/javascript",
        ".mjs": "text/javascript",
        ".json": "application/json",
        ".woff2": "font/woff2",
    }

    def end_headers(self):
        self.send_header("Cache-Control", "no-cache")
        super().end_headers()

    def log_message(self, *args):
        pass


class Server(ThreadingHTTPServer):
    # On Windows, address reuse would let two copies share one port.
    allow_reuse_address = False


def main():
    handler = partial(Handler, directory=str(APP))
    for port in PORTS:
        try:
            server = Server(("127.0.0.1", port), handler)
            break
        except OSError:
            continue
    else:
        sys.exit("사용할 수 있는 포트가 없어요. 열려 있는 다른 창을 닫고 다시 실행해 주세요.")

    url = f"http://127.0.0.1:{port}/"
    print(f"타임라인 영상 만들기: {url}")
    print("다 쓰고 나면 이 창을 닫으세요.", flush=True)
    if "--no-browser" not in sys.argv:
        webbrowser.open(url)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
