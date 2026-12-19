"""Continue the same running app after a host sleep. Start before soak exits."""
from soak import O, q, clock, check, stop, threading, probe, time, log, cycle, measure
import ctypes
def run():
    check()
    start = clock()
    log('continuous-start', start)
    threading.Thread(target=probe,args=(False,'extra-'),daemon=True).start()
    while not any(l[9:].startswith('end ') for l in (O/'soak.log').read_text(encoding='utf8').splitlines()[-5:]):
        if clock()-start>4500: raise TimeoutError('soak did not finish')
        time.sleep(2)
    threading.Thread(target=measure,daemon=True).start()
    log('second-sleep',clock())
    q.adb_shell('input keyevent 223')
    for _ in range(31):
        time.sleep(60)
        log('power',clock(),q.adb_shell('dumpsys power|grep mWakefulness='))
    q.adb_shell('input keyevent 224')
    q.adb_shell('wm dismiss-keyguard')
    time.sleep(4)
    log('second-awake',clock(),q.cdp('document.visibilityState'))
    i=0
    while clock()-start<7230:
        i+=1
        cycle(i,start)
    log('extended-end',clock())
    stop.set()
if __name__=='__main__':
    f=ctypes.windll.kernel32.SetThreadExecutionState
    if not f(0x80000001):raise OSError('host power request')
    try:run()
    finally:f(0x80000000)
