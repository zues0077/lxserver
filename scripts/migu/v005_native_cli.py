"""Linux 容器 V005 native CLI：输入 JSON {data_hex,key_hex}，输出 {"sign":...}"""
import sys, json, os, contextlib
sys.path.insert(0, '/server/server/musicAccount/_migu')
import importlib.util
spec = importlib.util.spec_from_file_location('uf', '/server/server/musicAccount/_migu/unicorn_final.py')
uf = importlib.util.module_from_spec(spec)
with open(os.devnull, 'w') as devnull, contextlib.redirect_stdout(devnull):
    spec.loader.exec_module(uf)
req = json.loads(sys.stdin.read())
data = bytes.fromhex(req['data_hex'])
key = bytes.fromhex(req['key_hex'])
with open(os.devnull, 'w') as devnull, contextlib.redirect_stdout(devnull):
    sign = uf.mg_sign_native(data, key)
print(json.dumps({'sign': sign}))
