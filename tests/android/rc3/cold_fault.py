"""Exhaust three retries, restart during cooldown and manually continue the failed chapter."""
from switch_cases import new, select, click, q, wait, snap, time, record, log

new()
q.mock_reset()
q.mock_config(llm={'scenario':'normal','delayMs':180,'failSequence':['429']*4})
select('甲')
click('AI 解析本章')
wait(lambda:len(q.mock_stats()['requests'])>=4,35)
time.sleep(1)
a=q.mock_stats()['requests']
assert len(a)==4 and not snap()[0]['done']
assert all(x['status']==429 for x in a)
q.cold_start()
select('甲')
click('AI 解析本章')
wait(lambda:snap()[0]['done']==1,30)
requests=q.mock_stats()['requests']
gaps=[y['start']-x['end'] for x,y in zip(requests,requests[1:])]
log('retry intervals',gaps)
record('coldFault',dict(gaps=gaps,status=[r['status'] for r in requests],done=snap()[0]['done']))
assert len(requests)==5 and requests[-1]['status']==200
assert all(ms>=minimum-100 for ms,minimum in zip(gaps,[2000,4000,8000,16000]))
