"""Run against an isolated API 36 v2preview. Persists only two synthetic books."""
import json
import time
from uuid import uuid4

import qg_driver as q
from cdp_setfile import build_expr


def click(label, scope='document'):
    q.cdp(f"[...{scope}.querySelectorAll('button')].find(b=>b.offsetWidth&&b.innerText.trim()==={json.dumps(label)}).click()")
    time.sleep(.45)


def open_task(title):
    click('书架')
    card = f"[...document.querySelectorAll('.book-card')].find(c=>c.querySelector('.book-title').innerText==={json.dumps(title)})"
    click('打开本书', card)
    click('角色与音色')
    click('外部解析（网页版大模型）')
    click('#1/1')
    # Capture the generated blob locally, without launching a download or touching clipboard.
    task = q.cdp_json("""(async()=>{
      let blob;
      const create=URL.createObjectURL, anchor=HTMLAnchorElement.prototype;
      const original=anchor.click;
      try {
        URL.createObjectURL=b=>{blob=b;return create.call(URL,b)};
        anchor.click=()=>{};
        [...document.querySelectorAll('button')].find(b=>b.innerText==='下载任务 JSON').click();
      } finally { URL.createObjectURL=create;anchor.click=original }
      return await blob.text()
    })()""")
    if task['bookTitle'] != title:
        raise ValueError('wrong active book')
    ch = task['chapters'][0]
    return dict(bookId=task['bookId'], taskId=task['taskId'], chapters=[dict(
        chapterId=ch['chapterId'], chapterDigest=ch['chapterDigest'],
        characters=[dict(id='shared', name='林舟')],
        annotations=[dict(lineId=line['id'], speakerId='shared' if i == 0 else 'narrator')
                     for i, line in enumerate(ch['lines'])])])


def submit(result, expected):
    value = json.dumps(json.dumps(result, ensure_ascii=False))
    q.cdp("(()=>{let t=document.querySelector('textarea');t.value=" + value +
          ";t.dispatchEvent(new Event('input',{bubbles:true}))})()")
    click('校验并预览')
    click('确认导入')
    wait_for(expected)


def wait_for(text):
    for _ in range(20):
        if q.cdp("document.body.innerText.includes(" + json.dumps(text) + ")"):
            return
        time.sleep(.25)
    raise RuntimeError('expected ' + text)


def main():
    if q.adb_shell('getprop ro.boot.qemu.avd_name') != 'qinggu_api36_clean':
        raise RuntimeError('requires isolated API 36 emulator')
    q.PKG = 'cn.qinggu.tts.v2preview'
    q.CDP_PORT = '9339'
    q.forward_cdp()
    prefix = 'V231-' + uuid4().hex[:8]
    a, b = prefix + 'A', prefix + 'B'
    click('书架')
    for title in [a, b]:
        q.cdp(build_expr(f'第一章 船票\n“还有两张船票。”\n{title[-1]}号门开了。', title + '.txt'))
        wait_for(title)
    first = open_task(a)
    submit(first, '导入成功')
    second = open_task(b)
    submit({**second, 'taskId': first['taskId']}, '任务编号属于另一本书')
    submit(second, '导入成功')
    for title in [a, b]:
        open_task(title)
        click('一键撤销')
        wait_for('已撤销导入')
    print('V231 two imports, task collision and both undo actions passed')


if __name__ == '__main__':
    main()
