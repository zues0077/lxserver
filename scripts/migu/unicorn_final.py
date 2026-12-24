"""独立完整版 Unicorn 运行 libmgsign.so（Linux 容器路径版，由 Dockerfile  COPY 到 _migu/）"""
import struct, sys, json, glob
sys.stdout.reconfigure(encoding='utf-8', errors='replace')
from unicorn import *
from unicorn.arm64_const import *

D=open('/server/server/musicAccount/_migu/libmgsign.so','rb').read()
BASE=0x10000000
STACK=0x20000000; STACK_SZ=0x200000
HEAP=0x30000000; HEAP_SZ=0x2000000
TP=0x40000000
mu=Uc(UC_ARCH_ARM64,UC_MODE_ARM)
mu.mem_map(BASE,0x10000); mu.mem_write(BASE,D[:0x5000])
mu.mem_map(STACK,STACK_SZ); mu.mem_map(HEAP,HEAP_SZ); mu.mem_map(TP,0x1000)
mu.mem_write(TP+0x28,b'\x00'*8)
mu.reg_write(UC_ARM64_REG_SP,STACK+STACK_SZ//2)
mu.reg_write(UC_ARM64_REG_TPIDR_EL0,TP)
GOT_EXTERN={
 0x7f40:('int',0x1690),0x7f48:('int',0x2c20),0x7f50:('int',0x12d0),0x7f58:('int',0x16c4),
 0x7f60:('int',0x2800),0x7f68:('int',0),0x7f70:('int',0x11e8),0x7f78:('int',0),
 0x7f80:('ext','memcpy_chk'),0x7f88:('int',0),0x7f90:('int',0x1550),0x7f98:('int',0x1440),
 0x7fa0:('int',0x26d0),0x7fa8:('int',0x213c),0x7fb0:('ext','vsprintf_chk'),0x7fb8:('ext','strlen'),
 0x7fc0:('ext','malloc'),0x7fc8:('ext','memcpy'),0x7fd0:('ext','memset'),0x7fd8:('int',0x16b4),
 0x7fe0:('ext','free'),0x7fe8:('ext','strcpy'),0x7ff0:('int',0),
}
for got,(kind,val) in GOT_EXTERN.items():
    mu.mem_write(BASE+got,struct.pack('<Q',BASE+val) if kind=='int' and val else b'\x00'*8)
mu.mem_map(0x50000000,0x10000000)
hp=[0x50000000+0x1000]
def heap_alloc(n):
    p=hp[0]; hp[0]=(p+n+0xfff)&~0xfff; return p
def cstr(s):
    p=heap_alloc(len(s)+1); mu.mem_write(p,s+b'\x00'); return p
def hook_code(uc,address,size,user):
    rel=address-BASE
    if rel==0x1144:
        v=uc.reg_read(UC_ARM64_REG_X3)&0xff
        x0=uc.reg_read(UC_ARM64_REG_X0)
        uc.mem_write(x0,('%02X'%v).encode('ascii')+b'\x00')
        uc.reg_write(UC_ARM64_REG_PC,uc.reg_read(UC_ARM64_REG_X30))
        return
    if not (0xf00<=rel<0x1090): return
    ins1,=struct.unpack_from('<I',D,rel+4)
    got=0x7000+((ins1>>10)&0xfff)*8
    kind,val=GOT_EXTERN.get(got,('int',0))
    x0=uc.reg_read(UC_ARM64_REG_X0);x1=uc.reg_read(UC_ARM64_REG_X1)
    x2=uc.reg_read(UC_ARM64_REG_X2);x3=uc.reg_read(UC_ARM64_REG_X3)
    lr=uc.reg_read(UC_ARM64_REG_X30)
    if kind=='int':
        uc.reg_write(UC_ARM64_REG_PC,BASE+val if val else lr); return
    name=val
    if name=='malloc': uc.reg_write(UC_ARM64_REG_X0,heap_alloc(x0))
    elif name=='free': pass
    elif name in ('memcpy','memcpy_chk'):
        uc.mem_write(x0,bytes(uc.mem_read(x1,x2))); uc.reg_write(UC_ARM64_REG_X0,x0)
    elif name=='memset': uc.mem_write(x0,bytes([x1&0xff])*x2); uc.reg_write(UC_ARM64_REG_X0,x0)
    elif name=='strlen': uc.reg_write(UC_ARM64_REG_X0,len(bytes(uc.mem_read(x0,4096)).split(b'\x00')[0]))
    elif name=='strcpy':
        s=bytes(uc.mem_read(x1,4096)).split(b'\x00')[0]+b'\x00'
        uc.mem_write(x0,s); uc.reg_write(UC_ARM64_REG_X0,x0)
    elif name=='vsprintf_chk':
        fmt=bytes(uc.mem_read(x3,32)).split(b'\x00')[0]
        if fmt==b'%02X': uc.mem_write(x0,('%02X'%(x3&0xff)).encode('ascii')+b'\x00')
    uc.reg_write(UC_ARM64_REG_PC,lr)
mu.hook_add(UC_HOOK_CODE,hook_code)
def call(addr,args):
    for i,v in enumerate(args): mu.reg_write([UC_ARM64_REG_X0,UC_ARM64_REG_X1,UC_ARM64_REG_X2,UC_ARM64_REG_X3][i],v)
    mu.reg_write(UC_ARM64_REG_PC,BASE+addr)
    mu.reg_write(UC_ARM64_REG_X30,BASE+0x4f00)
    try: mu.emu_start(BASE+addr,BASE+0x4f00,count=2000000)
    except UcError: pass
    return mu.reg_read(UC_ARM64_REG_X0)
def mg_sign_native(data,key):
    kp=cstr(key)
    ctx=call(0x11e8,[kp])
    dp=cstr(data)
    call(0x12d0,[ctx,dp,len(data)])
    out=call(0x1440,[ctx])
    return bytes(mu.mem_read(out,32)).decode('ascii')
if __name__=='__main__':
    print('selftest',mg_sign_native(b'abc',b'KEY'*32))
