from soak import *
check()
d=q.native_state()
log(d['status'],d['pausedForPlayback'],d['message'])
assert d['status']=='paused' and d['pausedForPlayback']
assert ' played ' in (O/'soak.log').read_text(encoding='utf8').splitlines()[-1]
q.forward_cdp()
# Wait for the original runner to settle on book C, leaving a 25 s pause
for i in range(90):
 if q.cdp("document.body.innerText.slice(0,80).includes('书丙')"):break
 time.sleep(.5)
else:raise TimeoutError()
book('乙')
click('章节目录')
click('闲时缓存')
time.sleep(1)
log(q.cdp("document.querySelector('.modal')?.innerText.slice(0,200)"))
click('继续缓存','.modal button')
time.sleep(3)
log(q.native_state()['status'], q.native_http_stats())
close_idle()
for _ in range(120):
 if q.native_state()['status']=='done':break
 time.sleep(1)
log('final',q.native_state()['status'],q.native_http_stats())
assert q.native_state()['status']=='done'
