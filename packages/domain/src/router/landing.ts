// INVITE LANDING — the interstitial page served when an invite link has landingMode
// on. ONE pure render (HTML string) shared by the redirector (the real public landing)
// and the API preview (shown in-app via an iframe) — single source of truth for the
// design. Presentation lives here (next to the Router) so both apps import it from
// @divulga/domain. No I/O, no DB.
//
// Why this page exists: ad platforms reject raw wa.me / chat.whatsapp.com links, so an
// affiliate needs an intermediate page before the WhatsApp redirect. The page shows the
// group (name + member count) and a single "continue" button that performs the real
// routing (?go=1 → optimistic reservation → 302).
//
// Group avatars are not stored (no photo URL on the group), so we render deterministic
// initials — a real avatar can be wired later without touching this contract.

export interface InviteLandingView {
  /** The group's display name (subject). null → generic copy. */
  groupName: string | null;
  /** Member count, when known. */
  members: number | null;
  /** Where the "continue" button points (the ?go=1 route). Use "#" for preview. */
  continueUrl: string;
  /** Preview mode: disables the button + shows a banner ("é assim que vai aparecer"). */
  preview?: boolean;
}

const ESCAPE: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ESCAPE[c]!);
}

function initials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return "?";
  if (parts.length === 1) return parts[0]!.slice(0, 2).toUpperCase();
  return (parts[0]![0]! + parts[parts.length - 1]![0]!).toUpperCase();
}

/** Renders the full interstitial HTML document (self-contained; no external assets). */
export function renderInviteLanding(v: InviteLandingView): string {
  const rawName = v.groupName?.trim() || "Grupo de WhatsApp";
  const name = escapeHtml(rawName);
  const ini = escapeHtml(initials(rawName));
  const membersLine =
    v.members != null
      ? `${v.members.toLocaleString("pt-BR")} ${v.members === 1 ? "membro" : "membros"}`
      : "Comunidade no WhatsApp";
  const href = escapeHtml(v.continueUrl);
  const disabledAttr = v.preview
    ? ' aria-disabled="true" tabindex="-1"'
    : "";
  const banner = v.preview
    ? `<div class="preview-banner">Pré-visualização — é assim que seu link vai aparecer</div>`
    : "";

  return `<!DOCTYPE html>
<html lang="pt-BR">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<meta name="robots" content="noindex" />
<title>${name}</title>
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body { height: 100%; }
  body {
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
    background: #f0f2f5;
    color: #111b21;
    display: flex; align-items: center; justify-content: center;
    min-height: 100%; padding: 24px;
  }
  .card {
    background: #fff; border-radius: 16px; box-shadow: 0 8px 30px rgba(0,0,0,.08);
    width: 100%; max-width: 380px; padding: 40px 28px; text-align: center;
  }
  .avatar {
    width: 96px; height: 96px; border-radius: 50%;
    background: linear-gradient(135deg, #25D366, #128C7E);
    color: #fff; font-size: 36px; font-weight: 600;
    display: flex; align-items: center; justify-content: center;
    margin: 0 auto 20px;
  }
  .name { font-size: 22px; font-weight: 700; margin-bottom: 6px; word-break: break-word; }
  .members { font-size: 14px; color: #667781; margin-bottom: 28px; }
  .btn {
    display: block; width: 100%; padding: 14px 20px;
    background: #25D366; color: #fff; font-size: 16px; font-weight: 600;
    border: none; border-radius: 10px; text-decoration: none; cursor: pointer;
    transition: background .15s ease;
  }
  .btn:hover { background: #1ebe5a; }
  .btn[aria-disabled="true"] { opacity: .65; pointer-events: none; }
  .hint { font-size: 12px; color: #8696a0; margin-top: 16px; }
  .preview-banner {
    background: #fff4d6; color: #7a5b00; font-size: 12px; font-weight: 500;
    padding: 8px 12px; border-radius: 8px; margin-bottom: 20px;
  }
</style>
</head>
<body>
  <main class="card">
    ${banner}
    <div class="avatar">${ini}</div>
    <h1 class="name">${name}</h1>
    <p class="members">${escapeHtml(membersLine)}</p>
    <a class="btn" href="${href}"${disabledAttr}>Entrar no grupo</a>
    <p class="hint">Você será redirecionado para o WhatsApp.</p>
  </main>
</body>
</html>`;
}
