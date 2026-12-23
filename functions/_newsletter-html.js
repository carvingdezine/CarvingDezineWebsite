// Turns the message typed in the admin into an email (HTML + plain text). Used for both the preview and the real send,
// so what is previewed is what goes out. No imports, so it can be tested on its own.
// Formatting: blank line = new paragraph, "# " = heading, "- " = bullet, **bold**, [text](https://link), ![alt](https://image),
// {name} = the client's name.

const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const FONT = "font-family:Outfit,'Segoe UI',Helvetica,Arial,sans-serif;";

// "Matthew Clark, 3 Geeks" -> "Matthew Clark"
export function shortName(name) { return String(name || '').split(',')[0].trim() || 'there'; }
export function fillName(text, name) { return String(text || '').replace(/\{name\}/gi, () => shortName(name)); }

function inline(raw) {
  // links are taken out first, so nothing inside an address is formatted
  const keep = [];
  const hold = (h) => { keep.push(h); return '\u0001' + (keep.length - 1) + '\u0002'; };
  const a = (href, text) => '<a href="' + esc(href) + '" style="color:#d9001b;text-decoration:underline">' + esc(text) + '</a>';
  let s = String(raw).replace(/[\u0001\u0002]/g, '');
  s = s.replace(/\[([^\]\n]+)\]\(((?:https?:\/\/|mailto:)[^\s)]+)\)/g, (m, t, u) => hold(a(u, t)));
  s = s.replace(/https?:\/\/[^\s<>()]+[^\s<>().,!?;:]/g, (u) => hold(a(u, u.replace(/^https?:\/\//, ''))));
  s = esc(s).replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
  return s.replace(/\u0001(\d+)\u0002/g, (m, i) => keep[+i]);
}

function blocks(message) {
  const P = 'margin:0 0 18px;font-size:16px;line-height:1.6;color:#26262b;' + FONT;
  return String(message || '').replace(/\r\n?/g, '\n').trim().split(/\n\s*\n/).map((b) => {
    const img = b.trim().match(/^!\[([^\]]*)\]\((https:\/\/[^\s)]+)\)$/);
    if (img) return '<img src="' + esc(img[2]) + '" alt="' + esc(img[1]) + '" width="520" style="display:block;width:100%;max-width:520px;height:auto;border-radius:12px;margin:0 0 18px"/>';
    let out = '', para = [], list = [];
    const flushP = () => { if (para.length) out += '<p style="' + P + '">' + para.map(inline).join('<br/>') + '</p>'; para = []; };
    const flushL = () => { if (list.length) out += '<ul style="margin:0 0 18px;padding-left:22px">' + list.map((x) => '<li style="' + P + 'margin:0 0 6px">' + inline(x) + '</li>').join('') + '</ul>'; list = []; };
    b.split('\n').forEach((line) => {
      const li = line.match(/^\s*[-*\u2022]\s+(.*)$/), h = line.match(/^#{1,3}\s+(.*)$/);
      if (li) { flushP(); list.push(li[1]); return; }
      flushL();
      if (h) { flushP(); out += '<h2 style="margin:0 0 12px;font-size:21px;line-height:1.3;color:#0b0b0d;' + FONT + '">' + inline(h[1]) + '</h2>'; return; }
      if (line.trim()) para.push(line.trim());
    });
    flushP(); flushL();
    return out;
  }).join('');
}

// m: {subject, message, btnText, btnUrl}
export function renderHtml(m, name, unsubUrl) {
  const btn = m.btnText && /^https?:\/\//.test(m.btnUrl || '')
    ? '<p style="margin:6px 0 26px"><a href="' + esc(m.btnUrl) + '" style="display:inline-block;background:#e8001d;color:#ffffff;text-decoration:none;font-weight:600;font-size:16px;padding:13px 26px;border-radius:10px;' + FONT + '">' + esc(fillName(m.btnText, name)) + '</a></p>' : '';
  return '<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"/><meta name="viewport" content="width=device-width,initial-scale=1"/><title>' + esc(fillName(m.subject, name)) + '</title></head>'
    + '<body style="margin:0;padding:0;background:#f3f3f5"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f3f3f5"><tr><td align="center" style="padding:28px 12px">'
    + '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:600px;background:#ffffff;border-radius:16px"><tr><td style="padding:30px 32px 0;font-size:15px;font-weight:700;letter-spacing:.06em;color:#0b0b0d;' + FONT + '">CARVING <span style="color:#e8001d">DEZINE</span></td></tr>'
    + '<tr><td style="padding:24px 32px 14px">' + blocks(fillName(m.message, name)) + btn + '</td></tr>'
    + '<tr><td style="padding:20px 32px 28px;border-top:1px solid #ececf0;font-size:13px;line-height:1.6;color:#6d6d76;' + FONT + '">Tanvi Shah, Carving Dezine, Mumbai &amp; Surat, India<br/><a href="https://carvingdezine.com" style="color:#6d6d76">carvingdezine.com</a><br/><br/>You are getting this because you have worked with or contacted Carving Dezine. <a href="' + esc(unsubUrl) + '" style="color:#6d6d76">Unsubscribe</a></td></tr></table>'
    + '</td></tr></table></body></html>';
}

export function renderText(m, name, unsubUrl) {
  const body = fillName(m.message, name).replace(/\r\n?/g, '\n').replace(/!\[([^\]]*)\]\(([^)\s]+)\)/g, '$2').replace(/\[([^\]\n]+)\]\(([^)\s]+)\)/g, '$1: $2').replace(/\*\*([^*\n]+)\*\*/g, '$1').replace(/^#{1,3}\s+/gm, '').trim();
  return body + (m.btnText && m.btnUrl ? '\n\n' + fillName(m.btnText, name) + ': ' + m.btnUrl : '')
    + '\n\n--\nTanvi Shah, Carving Dezine, Mumbai & Surat, India\nhttps://carvingdezine.com\nUnsubscribe: ' + unsubUrl + '\n';
}
