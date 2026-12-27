window.__ModuleLoader__.load({
  id: 'dsh-chatgpt-supervisor',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const { useState, useEffect } = React;
    const PANEL = 'gpt-dsh-archive';
    const API = '/__dsh_gpt_supervisor/api/snapshot';
    const FONT = '"Microsoft YaHei UI", "Segoe UI", "PingFang SC", sans-serif';
    const MONO = 'Consolas, "Cascadia Mono", "Microsoft YaHei", monospace';
    const STATUS = {
      created: ['已创建', '#64748b', '#eef2f7'],
      running_dsh: ['DSH 执行中', '#1d4ed8', '#e6efff'],
      review_preparing: ['整理验收证据', '#6d28d9', '#f0e9ff'],
      awaiting_gpt_review: ['等待 GPT 独立验收', '#6d28d9', '#f0e9ff'],
      awaiting_user: ['需要你决定 · 去 ChatGPT', '#9a5b04', '#fff2d8'],
      completed: ['GPT 验收通过', '#087f5b', '#e1f7ee'],
      stopped: ['已停止', '#64748b', '#eef2f7'],
      error: ['异常 · 需要处理', '#b42318', '#feeae8']
    };
    const VERDICT = {
      pass: ['通过', '#087f5b', '#e1f7ee'],
      repair: ['自动返修', '#1d4ed8', '#e6efff'],
      ask_user: ['需要你决定', '#9a5b04', '#fff2d8'],
      stop: ['停止', '#64748b', '#eef2f7'],
      repair_rejected_budget_exhausted: ['验收未通过 · 自动返修额度已用尽', '#9a5b04', '#fff2d8'],
      repair_launch_failed: ['返修发送失败', '#b42318', '#feeae8']
    };
    const KIND = { initial: '首次任务', auto_repair: 'GPT 自动返修', user_followup: '用户授权续跑' };
    const C = {
      text: 'var(--dsw-alias-label-primary, #172033)',
      sub: 'var(--dsw-alias-label-secondary, #5f6f85)',
      border: 'var(--dsw-alias-border-l1, #dce5ef)',
      card: 'var(--dsw-alias-bg-layer-1, #ffffff)',
      soft: 'var(--dsw-alias-bg-layer-2, #f4f7fb)',
      link: '#2563eb'
    };

    function fmt(t) {
      if (!t) return '—';
      const d = new Date(t);
      if (Number.isNaN(d.getTime())) return String(t);
      return d.toLocaleString('zh-CN', { hour12: false, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });
    }
    function badge(pair) {
      const [label, color, bg] = pair;
      return h('span', { style: { display: 'inline-block', padding: '4px 10px', borderRadius: 999, fontSize: 12.5, fontWeight: 700, color, background: bg, whiteSpace: 'nowrap' } }, label);
    }
    function Meta({ label, children }) {
      return h('div', { style: { display: 'flex', gap: 8, minWidth: 0, alignItems: 'baseline', lineHeight: 1.75 } },
        h('span', { style: { color: C.sub, fontSize: 12.5, flex: '0 0 auto' } }, label),
        h('span', { style: { color: C.text, minWidth: 0, overflowWrap: 'anywhere' } }, children));
    }
    function RoundCard({ round, isLatest }) {
      const [open, setOpen] = useState(isLatest);
      const kind = KIND[round.kind] || round.kind;
      const activities = round.toolActivity || [];
      const activityNodes = activities.slice(0, 80).map((a, i) => {
        const body = a.type === 'call'
          ? [h('code', { key: 'c', style: { color: C.text, fontFamily: MONO } }, a.name || 'tool'), ' ' + String(a.arguments || '').replace(/\s+/g, ' ').slice(0, 300)]
          : ('↳ ' + (a.error ? '错误：' + a.error : String(a.text || '').replace(/\s+/g, ' ').slice(0, 300)));
        return h('div', { key: i, style: { fontSize: 12.5, lineHeight: 1.7, color: C.sub, overflowWrap: 'anywhere', marginBottom: 3 } }, ...(Array.isArray(body) ? body : [body]));
      });
      let activityPanel = null;
      if (activities.length > 0) {
        const inner = [...activityNodes];
        if (activities.length > 80) inner.push(h('div', { key: 'more', style: { fontSize: 12.5, color: C.sub } }, `其余 ${activities.length - 80} 条见原始事件文件`));
        activityPanel = h('details', { style: { marginTop: 12 } },
          h('summary', { style: { cursor: 'pointer', fontSize: 13, fontWeight: 600, color: C.sub } }, `DSH 工具活动摘要（${activities.length} 条）`),
          h('div', { style: { marginTop: 8, borderLeft: `2px solid ${C.border}`, paddingLeft: 12 } }, ...inner));
      }
      return h('details', { open, onToggle: (e) => setOpen(e.currentTarget.open), style: { border: `1px solid ${C.border}`, borderRadius: 14, marginTop: 12, background: C.soft, overflow: 'hidden' } },
        h('summary', { style: { cursor: 'pointer', padding: '12px 16px', fontWeight: 700, fontSize: 14, color: C.text, listStylePosition: 'inside' } },
          `Round ${round.index} · ${kind}`,
          h('span', { style: { fontWeight: 400, color: C.sub, marginLeft: 10, fontSize: 12.5 } }, `${fmt(round.sentAt)} · ${round.accepted ? '已送达 DSH' : '未送达'}${round.stoppedAt ? ' · ' + fmt(round.stoppedAt) : ''}${round.status === 'running' ? ' · 执行中' : ''}`)),
        h('div', { style: { padding: '2px 16px 16px' } },
          h('div', { style: { fontWeight: 700, fontSize: 13, color: '#0f766e', margin: '6px 0 8px' } }, 'GPT → DSH 提示词原文'),
          h('pre', { style: { margin: 0, padding: '14px 16px', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', wordBreak: 'break-word', fontFamily: MONO, fontSize: 13.5, lineHeight: 1.7, color: C.text, background: C.card, border: `1px solid ${C.border}`, borderRadius: 12 } }, round.prompt || '（空）'),
          round.finalReply ? h(React.Fragment, null,
            h('div', { style: { fontWeight: 700, fontSize: 13, color: '#1e40af', margin: '16px 0 8px' } }, 'DSH 最终回复（执行侧自检，不是最终验收）'),
            h('pre', { style: { margin: 0, padding: '14px 16px', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', wordBreak: 'break-word', fontFamily: FONT, fontSize: 14, lineHeight: 1.75, color: C.text, background: C.card, border: `1px solid ${C.border}`, borderRadius: 12 } }, round.finalReply)) : null,
          round.error ? h('div', { style: { marginTop: 12, padding: '10px 12px', background: '#feeae8', color: '#912018', borderRadius: 10, fontSize: 13, whiteSpace: 'pre-wrap' } }, `本轮问题：${round.error}`) : null,
          activityPanel,
          round.rawEventsPath ? h('div', { style: { marginTop: 10, color: C.sub, fontSize: 12, overflowWrap: 'anywhere' } }, '原始事件：', h('code', { style: { fontFamily: MONO } }, round.rawEventsPath)) : null));
    }
    function MissionCard({ m }) {
      const st = STATUS[m.status] || [m.status, '#64748b', '#eef2f7'];
      const lr = m.lastReview;
      const verdict = lr ? (VERDICT[lr.verdict] || [lr.verdict, '#64748b', '#eef2f7']) : null;
      const lastN = (m.notifications || [])[m.notifications.length - 1];
      const ntext = lastN ? ({ sent: '飞书通知已发送', failed: '飞书通知发送失败', stored_no_target: '飞书通知待发：尚未配置接收目标', stored: '通知已保存，未发送' }[lastN.status] || lastN.status) : null;
      return h('section', { style: { background: C.card, border: `1px solid ${C.border}`, borderRadius: 20, padding: '22px 24px', marginBottom: 18, boxShadow: '0 8px 26px rgba(15,23,42,0.045)' } },
        h('div', { style: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 12, marginBottom: 12 } },
          h('h2', { style: { margin: 0, fontSize: 22, fontWeight: 750, letterSpacing: '-0.2px', color: C.text, flex: '1 1 auto', minWidth: 220 } }, m.title || '未命名任务'),
          badge(st)),
        h('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(290px, 1fr))', gap: '4px 28px', fontSize: 13, marginBottom: 10 } },
          h(Meta, { label: '工作目录' }, h('code', { style: { fontFamily: MONO, fontSize: 12.5 } }, m.workspace)),
          h(Meta, { label: 'ChatGPT 原线程' }, h('code', { style: { fontFamily: MONO, fontSize: 12.5 } }, m.threadId)),
          h(Meta, { label: 'DSH 会话' }, h('code', { style: { fontFamily: MONO, fontSize: 12.5 } }, m.dshSessionId)),
          h(Meta, { label: '自动返修' }, `${m.autoRepairsUsed} / ${m.maxAutoRepairs} 已用，剩余 ${Math.max(0, m.maxAutoRepairs - m.autoRepairsUsed)}`),
          h(Meta, { label: '最近更新' }, fmt(m.updatedAt)),
          h(Meta, { label: '任务创建' }, fmt(m.createdAt))),
        m.acceptanceCriteria ? h('div', { style: { marginTop: 10, padding: '10px 14px', borderRadius: 12, background: C.soft, fontSize: 13, lineHeight: 1.7, color: C.text } },
          h('span', { style: { color: C.sub, marginRight: 8 } }, '验收标准（发起时记录）'), m.acceptanceCriteria) : null,
        m.lastError ? h('div', { style: { marginTop: 12, padding: '10px 14px', borderRadius: 12, background: '#feeae8', color: '#912018', fontSize: 13, lineHeight: 1.7, overflowWrap: 'anywhere' } }, m.lastError) : null,
        m.pendingReview ? h('div', { style: { marginTop: 12, padding: '10px 14px', borderRadius: 12, background: '#f2edff', color: '#4c1d95', fontSize: 13 } }, `已把自动验收请求写回 ChatGPT 原线程（Round ${m.pendingReview.roundIndex}，${fmt(m.pendingReview.queuedAt)}）。请回到 ChatGPT 继续对话。`) : null,
        h('div', { style: { marginTop: 18, fontWeight: 700, fontSize: 15, color: C.text } }, `执行记录 · ${(m.rounds || []).length} 轮`),
        (m.rounds || []).length === 0 ? h('div', { style: { color: C.sub, fontSize: 13, marginTop: 8 } }, '还没有发送任何提示词。') : null,
        ...(m.rounds || []).slice().sort((a, b) => a.index - b.index).map((r, i, arr) => h(RoundCard, { key: `${m.id}-${r.index}`, round: r, isLatest: i === arr.length - 1 })),
        lr ? h('div', { style: { marginTop: 16, padding: '14px 16px', borderRadius: 14, background: verdict[2], border: `1px solid ${C.border}` } },
          h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: 10, alignItems: 'center', marginBottom: 6 } },
            h('span', { style: { fontWeight: 700, fontSize: 14, color: C.text } }, 'GPT 独立验收'),
            badge(verdict),
            h('span', { style: { color: C.sub, fontSize: 12.5 } }, fmt(lr.at))),
          h('div', { style: { color: C.text, fontSize: 13.5, lineHeight: 1.75, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' } }, lr.summary || '—'),
          lr.userMessage ? h('div', { style: { marginTop: 10, padding: '10px 12px', borderRadius: 10, background: 'rgba(255,255,255,0.65)', fontSize: 13.5, lineHeight: 1.7, color: C.text } },
            h('div', { style: { fontSize: 12, fontWeight: 700, color: '#9a5b04', marginBottom: 4 } }, 'GPT 留给你的话（请到 ChatGPT 原线程回复）'), lr.userMessage) : null) : null,
        m.lastReview && m.status === 'awaiting_user' && m.lastReview.verdict !== 'ask_user' ? h('div', { style: { marginTop: 12, padding: '10px 14px', borderRadius: 12, background: '#fff2d8', color: '#7a4600', fontSize: 13 } }, 'GPT 需要你决定：请回到 ChatGPT 原线程查看它的问题并回复。') : null,
        h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: '6px 18px', marginTop: 14, color: C.sub, fontSize: 12.5, alignItems: 'center' } },
          h('span', null, '只读档案：', h('code', { style: { fontFamily: MONO, fontSize: 12, overflowWrap: 'anywhere' } }, m.archivePath)),
          ntext ? h('span', { style: { color: lastN.status === 'failed' ? '#b42318' : C.sub } }, ntext) : null));
    }
    function Page() {
      const [data, setData] = useState(null);
      const [err, setErr] = useState(null);
      useEffect(() => {
        let dead = false;
        const load = async () => {
          try {
            const r = await fetch(API, { credentials: 'same-origin', cache: 'no-store' });
            if (!r.ok) throw new Error(`HTTP ${r.status}`);
            const next = await r.json();
            if (!dead) { setData(next); setErr(null); }
          } catch (e) { if (!dead) setErr(String(e && e.message || e)); }
        };
        void load();
        const id = window.setInterval(load, 2500);
        return () => { dead = true; window.clearInterval(id); };
      }, []);
      const missions = (data && data.missions) || [];
      return h('div', { style: { minHeight: '100%', overflowY: 'auto', padding: '28px 32px 56px', boxSizing: 'border-box', fontFamily: FONT, color: C.text } },
        h('div', { style: { maxWidth: 1180, margin: '0 auto' } },
          h('div', { style: { display: 'flex', flexWrap: 'wrap', alignItems: 'flex-end', gap: 14, marginBottom: 8 } },
            h('div', { style: { flex: '1 1 auto' } },
              h('div', { style: { fontSize: 12.5, letterSpacing: '0.08em', fontWeight: 700, color: '#0f766e', marginBottom: 6 } }, 'GPT × DSH · 只读实验档案'),
              h('h1', { style: { margin: 0, fontSize: 28, lineHeight: 1.25, fontWeight: 780, letterSpacing: '-0.4px' } }, '实验档案'),
              h('p', { style: { margin: '10px 0 0', color: C.sub, fontSize: 13.5, lineHeight: 1.7 } }, '查执行过程、读 GPT 写给 DSH 的提示词原文、看 GPT 的独立验收结论。这里只读；与 GPT 的对话和决定请回到 ChatGPT 原线程。')),
            h('div', { style: { color: C.sub, fontSize: 12, textAlign: 'right', whiteSpace: 'nowrap' } }, data ? `自动刷新 · ${fmt(data.updatedAt)}` : '读取中…')),
          err ? h('div', { style: { marginTop: 16, padding: '10px 14px', borderRadius: 12, background: '#feeae8', color: '#912018', fontSize: 13 } }, `暂时读不到档案：${err}`) : null,
          h('div', { style: { marginTop: 20 } },
            (!data && !err) ? h('div', { style: { color: C.sub, fontSize: 14, padding: '40px 0' } }, '正在读取实验档案…') : null,
            data && missions.length === 0 ? h('div', { style: { background: C.card, border: `1px solid ${C.border}`, borderRadius: 20, padding: '38px 32px', textAlign: 'center', color: C.sub, fontSize: 14, lineHeight: 1.8 } },
              h('div', { style: { fontSize: 34, marginBottom: 8 } }, '⧉'),
              h('div', { style: { fontWeight: 700, color: C.text, fontSize: 17, marginBottom: 6 } }, '还没有实验任务'),
              h('div', null, '在 ChatGPT 桌面端用 Codex / Work 原线程和 GPT 商量好计划，让它调用 DSH 工具启动任务。'),
              h('div', null, 'DSH 执行结束后，GPT 的验收与给你的报告仍会出现在同一条 ChatGPT 原线程里。')) : null,
            ...missions.map((m) => h(MissionCard, { key: m.id, m })))));
    }
    function Icon({ size = 16 }) {
      return h('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.7, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
        h('rect', { x: 4, y: 3.5, width: 13, height: 17, rx: 3 }),
        h('path', { d: 'M8 8h5M8 12h5M8 16h3' }),
        h('path', { d: 'M17 9.5l3 2.5-3 2.5' }));
    }
    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: PANEL }, Page));
        ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
          name: 'sidebar.panellist', id: PANEL, order: 30, label: () => '实验档案'
        }, Icon));
      }
    };
  }
});
