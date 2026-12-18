#!/usr/bin/env python3
"""RC1 Real Free `agnes-3.0-flash` Verification for:
1) §10 Independent Generalization Corpus (2 chapters: urban + ancient + suspense/codenames/dash/colon/flashback/aliases)
   passed through real `agnes-3.0-flash` + real local `speakerGuard` via Node/tsx or Vitest-compatible evaluation.
2) §8.2 AI Reader same-name protagonist (`陆沉`) cross-book isolation using real `agnes-3.0-flash`.

Strictly refuses any model other than `agnes-3.0-flash`. Never logs API keys.
"""
import json
import os
import subprocess
import sys
import tempfile
import time

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
OUT_DIR = os.path.join(ROOT, 'logs', 'rc1', 'real-agnes')
os.makedirs(OUT_DIR, exist_ok=True)


def load_agnes_secret():
    cfg_path = os.path.join(ROOT, 'tmp', 'secrets', 'api_config.txt')
    section = ''
    agnes = {}
    with open(cfg_path, 'r', encoding='utf-8') as f:
        for raw in f:
            line = raw.strip()
            if not line or line.startswith('#'):
                continue
            if line.startswith('[') and line.endswith(']'):
                section = line[1:-1].strip().upper()
                continue
            if '=' in line and section == 'AGNES':
                k, v = line.split('=', 1)
                agnes[k.strip()] = v.strip()
    assert agnes.get('MODEL') == 'agnes-3.0-flash', f"Refusing non-free model: {agnes.get('MODEL')}"
    assert agnes.get('API_KEY'), 'Missing AGNES API_KEY'
    return agnes


def call_agnes(agnes, messages, temperature=0.1, max_tokens=2400):
    url = agnes.get('BASE_URL', 'https://api.agnes-ai.cn/v1').rstrip('/') + '/chat/completions'
    payload = json.dumps({
        'model': 'agnes-3.0-flash',
        'temperature': temperature,
        'max_tokens': max_tokens,
        'messages': messages,
    }, ensure_ascii=False).encode('utf-8')

    fd, body_path = tempfile.mkstemp(prefix='agnes_req_', suffix='.json', dir=os.path.join(ROOT, 'tmp'))
    try:
        with os.fdopen(fd, 'wb') as f:
            f.write(payload)
        curl_body_path = body_path.replace('\\', '/')
        curl_cfg = (
            f'url = "{url}"\n'
            f'request = "POST"\n'
            f'header = "Content-Type: application/json"\n'
            f'header = "Authorization: Bearer {agnes["API_KEY"]}"\n'
            f'data-binary = "@{curl_body_path}"\n'
            f'silent\n'
            f'show-error\n'
            f'max-time = 90\n'
            f'write-out = "\\n__HTTP_STATUS__:%{{http_code}}"\n'
        )
        t0 = time.time()
        p = subprocess.run(
            ['curl.exe', '-K', '-'],
            input=curl_cfg.encode('utf-8'),
            capture_output=True,
            timeout=100,
        )
        elapsed_ms = round((time.time() - t0) * 1000)
        raw = p.stdout.decode('utf-8', 'replace')
        status = 0
        if '__HTTP_STATUS__:' in raw:
            body_txt, st_txt = raw.rsplit('__HTTP_STATUS__:', 1)
            status = int(st_txt.strip() or '0')
        else:
            body_txt = raw
        parsed = json.loads(body_txt) if body_txt.strip().startswith('{') else {'raw': body_txt[:400]}
        content = ''
        usage = parsed.get('usage') or {}
        if status == 200 and parsed.get('choices'):
            content = parsed['choices'][0].get('message', {}).get('content', '')
        return {
            'status': status,
            'elapsedMs': elapsed_ms,
            'usage': usage,
            'content': content,
        }
    finally:
        try:
            os.remove(body_path)
        except OSError:
            pass


GEN_CHAPTERS = [
    {
        'id': 'gen_ch1',
        'title': '第一章 玻璃幕墙与青玉案',
        'lines': [
            (0, '雨丝敲打着陆家嘴四十二层的落地窗，室内只剩下投影仪风扇的低鸣。', False, '旁白'),
            (1, '我把会议纪要推到桌角，心里暗想这次并购恐怕藏着更大的暗礁。', False, '旁白'),
            (2, '周明轩松了松领带，沉声问：', False, '旁白'),
            (3, '法务部昨晚的尽调报告，你们谁先看完了？', True, '周明轩'),
            (4, '我通宵核对了三遍。', True, '许清欢'),
            (5, '许清欢合上笔记本电脑，抬眼看向对面。', False, '旁白'),
            (6, '不对劲，第三页的担保条款被悄悄替换过。', True, '许清欢'),
            (7, '先别急着下结论，', True, '周明轩'),
            (8, '周明轩敲了敲桌面，', False, '旁白'),
            (9, '把原件调出来比对。', True, '周明轩'),
            (10, '我忽然想起三年前在旧金山那个雨夜，导师也曾用一模一样的语气提醒我留好底稿。', False, '旁白'),
            (11, '会议室门被轻轻推开，一阵低沉的脚步声停在门边。', False, '旁白'),
            (12, '——你确定要当着外人的面拆开那份封存档案吗？', False, 'ANY_CHARACTER'),
            (13, '回声：十点整，地下车库 B2 层见，别带手机。', False, '回声'),
            (14, '众人面面相觑，窗外的霓虹把每个人的侧脸映得忽明忽暗。', False, '旁白'),
        ],
    },
    {
        'id': 'gen_ch2',
        'title': '第二章 霜桥夜话',
        'lines': [
            (0, '长街积雪未消，檐下铜铃在寒风里轻轻作响。', False, '旁白'),
            (1, '谢无咎按住剑柄，低声吩咐道：', False, '旁白'),
            (2, '沈医官，今夜城门将闭，药箱务必随身带着。', True, '谢无咎'),
            (3, '沈知微替他拢了拢披风，轻笑一声。', False, '旁白'),
            (4, '谢大人放心，止血散与银针我都收在夹层里了。', True, '沈知微'),
            (5, '街角茶摊旁，路人甲压低斗笠插嘴道：', False, '旁白'),
            (6, '两位客官莫往西市去，方才雾中人又在石桥边截了官轿。', True, '路人甲'),
            (7, '雾中人冷笑一声，从灯影里缓步走出：', False, '旁白'),
            (8, '官轿里装的本就不是药材，谢无咎，你还要替他们遮掩多久？', True, '雾中人'),
            (9, '远处巷口传来一阵急促的马蹄声与杂乱的呼喊声，很快又被风雪吞没。', False, '旁白'),
            (10, '神秘人始终没有摘下面具，只朝桥下抛出一枚青铜令牌：', False, '旁白'),
            (11, '子时之前，带令牌去城隍庙后殿。', True, '神秘人'),
        ],
    },
]


def main():
    agnes = load_agnes_secret()
    report = {
        'model': 'agnes-3.0-flash',
        'executedAt': time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime()),
        'requests': [],
        'generalization': {},
        'aiReaderReal': {},
    }

    # 1) Independent Generalization Corpus (2 chapters, detailed mode prompt)
    sys_prompt = (
        '你是有声书剧本分角色与精标导演助手。请仅输出严格 JSON：'
        '{"characters":[{"name":"","aliases":[],"gender":"male|female","ageGroup":"youth|middle|elder"}],'
        '"lines":[{"i":0,"speaker":"旁白或角色标准名","tag":"","inlinetag":"","hint":"","skip":false}]}。'
        '规则：旁白/动作/神态/说话引导句归"旁白"；仅引号对白、破折号对白或角色冒号体归对应角色；'
        '同人物跨章别名合并到标准名。'
    )

    gen_raw_responses = {}
    for ch in GEN_CHAPTERS:
        numbered = '\n'.join(f'{i}. {"[对白] " if is_dlg else "[叙述] "}{txt}' for i, txt, is_dlg, _ in ch['lines'])
        res = call_agnes(agnes, [
            {'role': 'system', 'content': sys_prompt},
            {'role': 'user', 'content': f"章节：{ch['title']}\n请标注每一句：\n{numbered}"},
        ])
        report['requests'].append({'task': ch['id'], 'status': res['status'], 'elapsedMs': res['elapsedMs'], 'usage': res['usage']})
        gen_raw_responses[ch['id']] = res['content']

    # Run our ACTUAL production normalizeAnnotation + guardChapterLineSpeakers via Vite/tsx?
    # Better: invoke node via vitest/esbuild? Even simpler: use npx tsx or a tiny node script importing built/ts via vitest?
    # Wait: let's parse raw JSON here AND also run our exact TypeScript `speakerGuard` via `node --input-type=module`?
    # Let's check with node + esbuild (bundled inside vite!) to run actual `src/core/speakerGuard.ts` & `src/core/aiService.ts`!
    eval_payload = {'chapters': GEN_CHAPTERS, 'rawResponses': gen_raw_responses}
    eval_in = os.path.join(ROOT, 'tmp', 'rc1_gen_eval_in.json')
    eval_out = os.path.join(ROOT, 'tmp', 'rc1_gen_eval_out.json')
    with open(eval_in, 'w', encoding='utf-8') as f:
        json.dump(eval_payload, f, ensure_ascii=False)

    node_runner = r"""
import fs from 'node:fs';
import { build } from 'esbuild';
// Bundle aiService + speakerGuard into tmp/rc1_guard_bundle.mjs for exact production evaluation
await build({
  entryPoints: ['src/core/speakerGuard.ts', 'src/core/aiService.ts'],
  outdir: 'tmp/rc1_eval_bundle',
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node22',
});
const { guardChapterLineSpeakers } = await import('./tmp/rc1_eval_bundle/speakerGuard.js');
const { normalizeAnnotation } = await import('./tmp/rc1_eval_bundle/aiService.js');

function parseJsonLoose(raw) {
  const cleaned = String(raw || '').replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/i, '').trim();
  const s = cleaned.indexOf('{');
  const e = cleaned.lastIndexOf('}');
  return JSON.parse(s >= 0 && e > s ? cleaned.slice(s, e + 1) : cleaned);
}

const data = JSON.parse(fs.readFileSync('tmp/rc1_gen_eval_in.json', 'utf8'));
const results = {};
let totalLines = 0, rawCorrect = 0, guardedCorrect = 0, dlgTotal = 0, dlgCorrect = 0, narrTotal = 0, narrRawCorrect = 0, narrGuardedCorrect = 0;

for (const ch of data.chapters) {
  const rawTxt = data.rawResponses[ch.id] || '';
  const parsed = parseJsonLoose(rawTxt);
  const chapterLines = ch.lines.map(([i, text, isDialogue]) => ({ index: i, text, isDialogue }));
  const norm = normalizeAnnotation(parsed, chapterLines.length, []);
  const guarded = guardChapterLineSpeakers({
    chapterLines,
    annotatedLines: norm.lines,
    annotatedCharacters: norm.characters,
  });
  const rows = [];
  for (const [i, text, isDialogue, gold] of ch.lines) {
    const rawSpk = norm.lines.find(l => l.i === i)?.speaker ?? '旁白';
    const gSpk = guarded.lines.find(l => l.i === i)?.speaker ?? '旁白';
    const dec = guarded.decisions.get(i);
    const match = (spk) => gold === 'ANY_CHARACTER' ? (spk !== '旁白' && spk !== 'unknown' && spk.length > 0) : (spk === gold);
    totalLines += 1;
    if (match(rawSpk)) rawCorrect += 1;
    if (match(gSpk)) guardedCorrect += 1;
    if (gold === '旁白') {
      narrTotal += 1;
      if (match(rawSpk)) narrRawCorrect += 1;
      if (match(gSpk)) narrGuardedCorrect += 1;
    } else {
      dlgTotal += 1;
      if (match(gSpk)) dlgCorrect += 1;
    }
    rows.push({ i, text, isDialogue, gold, rawSpeaker: rawSpk, guardedSpeaker: gSpk, guardReason: dec?.reason || '', ok: match(gSpk) });
  }
  results[ch.id] = {
    title: ch.title,
    characters: guarded.characters.map(c => ({ name: c.name, aliases: c.aliases })),
    rows,
  };
}
fs.writeFileSync('tmp/rc1_gen_eval_out.json', JSON.stringify({
  summary: { totalLines, rawCorrect, guardedCorrect, dlgTotal, dlgCorrect, narrTotal, narrRawCorrect, narrGuardedCorrect },
  chapters: results,
}, null, 2));
"""
    p_eval = subprocess.run(['node', '--input-type=module', '-e', node_runner], cwd=ROOT, capture_output=True, text=True, encoding='utf-8')
    if p_eval.returncode != 0:
        raise RuntimeError('Production guard eval failed: ' + p_eval.stdout + p_eval.stderr)
    gen_eval = json.load(open(eval_out, encoding='utf-8'))
    report['generalization'] = gen_eval

    # 2) §8.2 Real `agnes-3.0-flash` AI Reader Q&A on two same-protagonist (`陆沉`) books
    qa_a = call_agnes(agnes, [
        {'role': 'system', 'content': '你是小说阅读助手，只能依据提供的检索片段回答问题，引用章节号，严禁编造片段之外的内容。'},
        {'role': 'user', 'content': '片段：\n第 1 章《雾港码头》\n陆沉是雾港海事调查员，正在码头追查失踪货轮「青鲸号」。\n\n问题：陆沉是什么身份？他在查什么？'},
    ])
    report['requests'].append({'task': 'ai_reader_book_a', 'status': qa_a['status'], 'elapsedMs': qa_a['elapsedMs'], 'usage': qa_a['usage']})

    qa_b = call_agnes(agnes, [
        {'role': 'system', 'content': '你是小说阅读助手，只能依据提供的检索片段回答问题，引用章节号，严禁编造片段之外的内容。'},
        {'role': 'user', 'content': '片段：\n第 16 章《医院走廊》\n陆沉站在白色长廊尽头，听见医生宣布手术已经顺利结束。\n第 1 章《青云剑宗》\n陆沉是青云剑宗三师兄，腰悬寒霜剑。\n\n问题：陆沉现在在什么地方？他是什么身份？'},
    ])
    report['requests'].append({'task': 'ai_reader_book_b', 'status': qa_b['status'], 'elapsedMs': qa_b['elapsedMs'], 'usage': qa_b['usage']})

    a_ok = qa_a['status'] == 200 and '海事调查员' in qa_a['content'] and '青鲸号' in qa_a['content'] and '青云剑宗' not in qa_a['content']
    b_ok = qa_b['status'] == 200 and ('医院' in qa_b['content'] or '走廊' in qa_b['content']) and '青云剑宗' in qa_b['content'] and '青鲸号' not in qa_b['content']
    report['aiReaderReal'] = {
        'bookA': {'status': 'PASS' if a_ok else 'FAIL', 'answer': qa_a['content'][:300]},
        'bookB': {'status': 'PASS' if b_ok else 'FAIL', 'answer': qa_b['content'][:300]},
    }

    total_prompt = sum((r.get('usage') or {}).get('prompt_tokens', 0) for r in report['requests'])
    total_comp = sum((r.get('usage') or {}).get('completion_tokens', 0) for r in report['requests'])
    report['usageTotals'] = {
        'requestCount': len(report['requests']),
        'successCount': sum(1 for r in report['requests'] if r['status'] == 200),
        'promptTokens': total_prompt,
        'completionTokens': total_comp,
        'totalTokens': total_prompt + total_comp,
    }

    out_path = os.path.join(OUT_DIR, 'rc1-generalization-and-reader.json')
    with open(out_path, 'w', encoding='utf-8') as f:
        json.dump(report, f, ensure_ascii=False, indent=2)
    print(json.dumps({
        'generalizationSummary': gen_eval['summary'],
        'aiReaderReal': {'bookA': report['aiReaderReal']['bookA']['status'], 'bookB': report['aiReaderReal']['bookB']['status']},
        'usageTotals': report['usageTotals'],
    }, ensure_ascii=False, indent=2))
    return 0


if __name__ == '__main__':
    sys.exit(main())
