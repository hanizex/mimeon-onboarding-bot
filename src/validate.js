// Checks an experiment config before it goes to D1 (scripts/push-config.mjs and the tests use it).
const ACTIONS = ['memo', 'guide', 'support', 'critical', 'app', 'feedback', 'participation'];
const REQUIRED_TEXTS = ['help', 'unknown_text', 'menu_prompt', 'memo', 'memo_not_ready', 'support_prompt', 'critical_prompt', 'support_saved',
  'support_cancel_btn', 'support_done_btn', 'support_done', 'support_nothing', 'support_cancelled', 'part_menu', 'part_delete_confirm', 'part_delete_done'];

export function validateConfig(c, base) {
  const errs = [];
  const T = Object.assign({}, (base && base.texts) || {}, c.texts || {});
  const need = (k, where) => { if (k && !(k in T)) errs.push(where + ': no text "' + k + '"'); };
  if (!c.code || !/^[a-z0-9_-]+$/.test(c.code)) errs.push('code: lowercase letters, digits, _ and - only');
  if (!['draft', 'active', 'closed', 'archived'].includes(c.status)) errs.push('status: draft | active | closed | archived');
  for (const k of REQUIRED_TEXTS) need(k, 'texts');
  (c.onboarding || []).forEach((s, i) => {
    if (!s.key) errs.push('onboarding[' + i + ']: key');
    need(s.text, 'onboarding[' + i + ']');
    if (!Array.isArray(s.buttons) || !s.buttons.length) errs.push('onboarding[' + i + ']: buttons');
    (s.buttons || []).forEach((b, j) => { if (b.value == null) errs.push('onboarding[' + i + '].buttons[' + j + ']: value'); if (b.label_text) need(b.label_text, 'onboarding[' + i + ']'); });
  });
  for (const row of c.menu || []) for (const a of row) {
    if (!ACTIONS.includes(a)) errs.push('menu: unknown action "' + a + '"');
    else if (a !== 'app') need('btn_' + a, 'menu');
  }
  (c.rules || []).forEach((r, i) => {
    const w = 'rules[' + i + ']';
    if (!r.id) errs.push(w + ': id');
    if (!Array.isArray(r.after) || !r.after.length) errs.push(w + ': after (list of events)');
    if (!Array.isArray(r.days) || !r.days.length || r.days.some((d) => !(d >= 0))) errs.push(w + ': days (list of numbers)');
    need(r.text, w);
    if (r.button) { need(r.button.text, w); if (r.button.text_started) need(r.button.text_started, w); }
  });
  if (c.survey) {
    if (!c.survey.key) errs.push('survey: key');
    if (!(c.survey.questions || []).length) errs.push('survey: questions');
    for (const k of ['survey_intro', 'survey_header', 'survey_progress', 'survey_done', 'survey_text_only', 'survey_resume', 'survey_already_done']) need(k, 'survey');
  }
  if (c.links) for (const [k, list] of Object.entries(c.links.options || {})) for (const l of list) if (!/^https:\/\//.test(l.url || '')) errs.push('links.' + k + ': https url');
  for (const [code, ch] of Object.entries(c.entries || {})) if (!/^[A-Za-z0-9_-]{1,64}$/.test(code)) errs.push('entries: "' + code + '" (A-Z a-z 0-9 _ -, up to 64; Telegram start limit) -> ' + ch);
  return errs;
}
