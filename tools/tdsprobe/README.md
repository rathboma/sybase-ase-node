# tdsprobe: a raw TDS 5.0 workbench

`tdsprobe.py` is a small, dependency-free Python client that logs in to ASE
and lets you send **hand-built request tokens** and see the decoded response
tokens. The tokens-and-commands research used it to verify
`docs/protocol/03-commands-and-tokens.md` against a live server. Use it for
**VERIFY LIVE** experiments the driver can't express yet: odd capability bits,
malformed or unusual requests, OPTIONCMD, DYNAMIC variants and so on.

It is a probe, not a reference implementation. It was written from scratch,
with no code from other drivers. Don't port it into `src/`.

```sh
# defaults: ASE_HOST=127.0.0.1 ASE_PORT=5000 ASE_USER=sa ASE_PASSWORD=sybase
python3 tools/tdsprobe/tdsprobe.py            # smoke test: login + one select
```

Write experiments as small scripts next to your scratch work. `harness.py`
reconnects automatically if an experiment kills the session:

```python
import sys; sys.path.insert(0, 'tools/tdsprobe')
from harness import *

c = H(res=[67])       # response-capability bits to set (67 = NO_TDSCONTROL here)
cc = c.c
cc.run(lang("select name, dbid from master..sysdatabases where dbid = 1"), 'rowfmt')
print(cc.state['fmt'])                       # decoded row format
cc.run(lang("select @p0 as x", params=[p_int('@p0', 42)]), 'language + params')
cc.run(dynamic(0x01, 0, 'd1', 'create proc d1 as select 1'), 'dynamic prepare')
cc.run(dbrpc('sp_who', has_params=False), 'rpc')
```

Useful knobs: `Conn(req=[...], res=[...], pktsize=..., charset=...)` sets the
request/response capability bit numbers, the requested packet size and the
client charset. `parse(buf)` decodes any server byte string. `length_class(tok)`
gives the length rule encoded in a token's class bits.

Caveat: a dynamic PREPARE **without** the `create proc <id> as` prefix can
crash the server task (see 03-commands-and-tokens.md). The server keeps
running, but your session drops.
