import { escapeHtml } from "../lib/html.ts";

/**
 * The legal and information pages, by clean URL, and the operator details filled into them.
 *
 * The files hold placeholders only (`#op-name`, `#op-address`, `#op-email`); the real name,
 * address and e-mail come from `WASGEHT_OPERATOR_NAME`, `_ADDRESS` and `_EMAIL` so they are never
 * written into the repository. Read once at boot. Escaped, because they are text and not markup;
 * a newline in the address becomes a line break. An unset variable leaves the placeholder, which
 * says plainly that the detail is missing.
 *
 * The paragraph `#sealed-note` says that personal values are stored encrypted, so it is only there
 * when `WASGEHT_DATA_KEY` is set and that is true. `#offsite-note` likewise: it names who keeps a copy
 * of the backups outside the house, from `WASGEHT_OFFSITE_BACKUP` ("Firma, Inc., USA").
 */
export const LEGAL_PAGES: Readonly<Record<string, string>> = {
  "/impressum": "impressum.html",
  "/datenschutz": "datenschutz.html",
  "/daten": "daten.html",
  "/ki": "ki.html",
  // The file names too, so a link to the file itself does not show the bare placeholders.
  // They stay behind the gate (not in `PUBLIC_PATHS`); the clean URL is the public one.
  "/impressum.html": "impressum.html",
  "/datenschutz.html": "datenschutz.html",
  "/daten.html": "daten.html",
  "/ki.html": "ki.html",
};

/** The clean URLs of `LEGAL_PAGES`; their trailing-slash forms are redirected here (`route`). */
export const LEGAL_CLEAN_URLS: ReadonlySet<string> = new Set(Object.keys(LEGAL_PAGES).filter((p) => !p.endsWith(".html")));

/**
 * The operator's address, readable and copyable for a person and awkward for an address
 * harvester, without a script (the legal pages carry none). No `mailto:` link, which is what
 * harvesters look for first; every character as a numeric entity, so the plain text "@" never
 * appears in the source; and a decoy inside the domain in a `hidden` span, which a browser
 * neither shows nor copies but a scraper that ignores markup reads as part of the address.
 */
function guardedEmail(address: string): string {
  const entities = (text: string) => [...text].map((c) => `&#${c.codePointAt(0)};`).join("");
  const at = address.lastIndexOf("@");
  if (at <= 0) return escapeHtml(address);
  return `${entities(address.slice(0, at))}&#64;<span hidden>keinspam.</span>${entities(address.slice(at + 1))}`;
}

/** Fills the operator's details into a legal page, in place of the placeholders that have a value. */
export function legalPageFiller(env: Record<string, string | undefined>): (html: string) => string {
  const operator: ReadonlyArray<{ id: string; html: string | null }> = [
    { id: "op-name", raw: env["WASGEHT_OPERATOR_NAME"] },
    { id: "op-address", raw: env["WASGEHT_OPERATOR_ADDRESS"] },
    { id: "op-email", raw: env["WASGEHT_OPERATOR_EMAIL"] },
  ].map(({ id, raw }) => {
    const value = (raw ?? "").trim();
    if (value === "") return { id, html: null };
    if (id === "op-email") return { id, html: guardedEmail(value) };
    // A `.env` file cannot hold a real newline in most tools, so a literal `\n` counts as one.
    const lines = value.split(/\r?\n|\\n/).map((l) => escapeHtml(l.trim()));
    return { id, html: lines.join("<br>") };
  });

  /** With a name set and no postal address, the address line is left out rather than shown as missing. */
  const dropAddress = operator.some((o) => o.id === "op-name" && o.html !== null)
    && operator.some((o) => o.id === "op-address" && o.html === null);

  const sealed = (env["WASGEHT_DATA_KEY"] ?? "").trim() !== "";

  const offsite = (env["WASGEHT_OFFSITE_BACKUP"] ?? "").trim();
  const offsiteName = escapeHtml(offsite.split(",")[0]!.trim());

  return (html) => {
    let out = dropAddress ? html.replace(/\n?<span id="op-address">[^<]*<\/span>/g, "") : html;
    if (!sealed) out = out.replace(/\n?[ \t]*<p id="sealed-note">[^]*?<\/p>/g, "");
    out = offsite === ""
      ? out.replace(/\n?[ \t]*<p id="offsite-note">[^]*?<\/p>/g, "")
      : out.replaceAll("OFFSITE_NAME", () => offsiteName).replaceAll("OFFSITE_FULL", () => escapeHtml(offsite));
    for (const { id, html: value } of operator) {
      if (value === null) continue;
      // A function, so a `$` in somebody's address is not read as a replacement pattern.
      out = out.replace(new RegExp(`(<span id="${id}">)[^<]*(</span>)`, "g"), (_m, open: string, close: string) =>
        `${open}${value}${close}`,
      );
    }
    return out;
  };
}
