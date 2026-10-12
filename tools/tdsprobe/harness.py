import os, sys; sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from tdsprobe import *
class H:
    def __init__(self, **kw):
        self.kw = kw; self.c = None; self.connect()
    def connect(self):
        self.c = Conn(verbose=False, **self.kw); self.c.verbose = True
    def run(self, payload, label, timeout=10):
        try:
            return self.c.run(payload, label, timeout)
        except (EOFError, ConnectionError, OSError) as e:
            print('  !!! connection lost: %r -> reconnecting' % (e,))
            self.connect()
            return None
