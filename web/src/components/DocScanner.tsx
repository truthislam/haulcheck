import { useEffect, useState } from "react";
import { tr, type DriverLang } from "../lib/driverI18n";

type ScanPage = {
  id: string;
  url: string;
  img: HTMLImageElement;
  rot: number; // 0, 90, 180, 270
};

function renderPageToCanvas(page: ScanPage, enhance: boolean, cropEdge: boolean, maxDim = 1600): HTMLCanvasElement {
  const rad = (page.rot % 360 + 360) % 360;
  const swap = rad === 90 || rad === 270;
  const iw = page.img.naturalWidth || page.img.width;
  const ih = page.img.naturalHeight || page.img.height;
  const trim = cropEdge ? 0.05 : 0;
  const sx = Math.round(iw * trim);
  const sy = Math.round(ih * trim);
  const sw = Math.max(10, Math.round(iw * (1 - trim * 2)));
  const sh = Math.max(10, Math.round(ih * (1 - trim * 2)));
  const rawW = swap ? sh : sw;
  const rawH = swap ? sw : sh;
  const scale = Math.min(1, maxDim / Math.max(rawW, rawH));
  const cw = Math.max(1, Math.round(rawW * scale));
  const ch = Math.max(1, Math.round(rawH * scale));

  const c = document.createElement("canvas");
  c.width = cw;
  c.height = ch;
  const ctx = c.getContext("2d")!;
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, cw, ch);
  ctx.save();
  ctx.translate(cw / 2, ch / 2);
  ctx.rotate((rad * Math.PI) / 180);
  const dw = swap ? ch : cw;
  const dh = swap ? cw : ch;
  ctx.drawImage(page.img, sx, sy, sw, sh, -dw / 2, -dh / 2, dw, dh);
  ctx.restore();

  if (enhance) {
    const imgData = ctx.getImageData(0, 0, cw, ch);
    const d = imgData.data;
    for (let i = 0; i < d.length; i += 4) {
      const lum = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
      // Adaptive paper-white threshold & crisp ink contrast
      const stretched = lum > 178 ? 255 : Math.max(0, Math.min(255, Math.round((lum - 42) * 1.65)));
      d[i] = stretched;
      d[i + 1] = stretched;
      d[i + 2] = stretched;
    }
    ctx.putImageData(imgData, 0, 0);
  }
  return c;
}

async function canvasToJpegBytes(c: HTMLCanvasElement, quality = 0.84): Promise<Uint8Array> {
  const blob = await new Promise<Blob>((ok, no) => c.toBlob((b) => (b ? ok(b) : no(new Error("Canvas encode failed"))), "image/jpeg", quality));
  return new Uint8Array(await blob.arrayBuffer());
}

// Pure-JS multi-page PDF generator using JPEG DCTDecode streams (zero dependencies).
async function buildMultiPagePdf(canvases: HTMLCanvasElement[]): Promise<Blob> {
  const chunks: Uint8Array[] = [];
  const offsets: number[] = [];
  let pos = 0;
  const enc = new TextEncoder();
  const pushStr = (s: string) => { const b = enc.encode(s); chunks.push(b); pos += b.length; };
  const pushBytes = (b: Uint8Array) => { chunks.push(b); pos += b.length; };

  pushStr("%PDF-1.4\n%\xE2\xE3\xCF\xD3\n");
  const totalPages = canvases.length;
  // Obj 1: Catalog, Obj 2: Pages, then per page: Page obj, Content obj, Image XObject
  const pageObjIds = canvases.map((_, i) => 3 + i * 3);
  offsets[1] = pos;
  pushStr("1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n");
  offsets[2] = pos;
  pushStr(`2 0 obj\n<< /Type /Pages /Kids [${pageObjIds.map((n) => `${n} 0 R`).join(" ")}] /Count ${totalPages} >>\nendobj\n`);

  for (let i = 0; i < totalPages; i++) {
    const c = canvases[i];
    const jpg = await canvasToJpegBytes(c, 0.84);
    const pw = 612; // 8.5 in at 72pt/in
    const ph = Math.round((c.height / Math.max(1, c.width)) * pw);
    const pageId = 3 + i * 3;
    const contId = pageId + 1;
    const imgId = pageId + 2;
    const stream = `q\n${pw} 0 0 ${ph} 0 0 cm\n/Im0 Do\nQ\n`;

    offsets[pageId] = pos;
    pushStr(`${pageId} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${pw} ${ph}] /Resources << /XObject << /Im0 ${imgId} 0 R >> >> /Contents ${contId} 0 R >>\nendobj\n`);

    offsets[contId] = pos;
    pushStr(`${contId} 0 obj\n<< /Length ${stream.length} >>\nstream\n${stream}endstream\nendobj\n`);

    offsets[imgId] = pos;
    pushStr(`${imgId} 0 obj\n<< /Type /XObject /Subtype /Image /Width ${c.width} /Height ${c.height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${jpg.length} >>\nstream\n`);
    pushBytes(jpg);
    pushStr("\nendstream\nendobj\n");
  }

  const xrefStart = pos;
  const maxObj = 2 + totalPages * 3;
  pushStr(`xref\n0 ${maxObj + 1}\n0000000000 65535 f \n`);
  for (let id = 1; id <= maxObj; id++) {
    pushStr(String(offsets[id] ?? 0).padStart(10, "0") + " 00000 n \n");
  }
  pushStr(`trailer\n<< /Size ${maxObj + 1} /Root 1 0 R >>\nstartxref\n${xrefStart}\n%%EOF`);
  return new Blob(chunks.map((u) => new Uint8Array(u)), { type: "application/pdf" });
}

export default function DocScanner({
  title,
  lang,
  onSave,
  onClose,
}: {
  title: string;
  lang: DriverLang;
  onSave: (file: { name: string; mime: string; blob: Blob }) => void;
  onClose: () => void;
}) {
  const [pages, setPages] = useState<ScanPage[]>([]);
  const [enhance, setEnhance] = useState(true);
  const [cropEdge, setCropEdge] = useState(false);
  const [previewUrls, setPreviewUrls] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    const next: Record<string, string> = {};
    for (const p of pages) {
      next[p.id] = renderPageToCanvas(p, enhance, cropEdge, 700).toDataURL("image/jpeg", 0.78);
    }
    setPreviewUrls(next);
  }, [pages, enhance, cropEdge]);

  useEffect(() => () => {
    for (const p of pages) URL.revokeObjectURL(p.url);
  }, [pages]);

  async function addFiles(list: FileList | null) {
    if (!list?.length) return;
    const added: ScanPage[] = [];
    for (const f of Array.from(list)) {
      const url = URL.createObjectURL(f);
      const img = await new Promise<HTMLImageElement>((ok, no) => {
        const i = new Image();
        i.onload = () => ok(i);
        i.onerror = no;
        i.src = url;
      }).catch(() => null);
      if (img) added.push({ id: `${Date.now()}-${Math.random().toString(36).slice(2)}`, url, img, rot: 0 });
    }
    setPages((prev) => [...prev, ...added]);
  }

  async function saveScan() {
    if (!pages.length) return;
    setBusy(true);
    try {
      const rendered = pages.map((p) => renderPageToCanvas(p, enhance, cropEdge, 1600));
      if (rendered.length === 1) {
        const blob = await new Promise<Blob>((ok) => rendered[0].toBlob((b) => ok(b!), "image/jpeg", 0.86));
        onSave({ name: `scan-${Date.now()}.jpg`, mime: "image/jpeg", blob });
      } else {
        const pdf = await buildMultiPagePdf(rendered);
        onSave({ name: `scan-${rendered.length}p-${Date.now()}.pdf`, mime: "application/pdf", blob: pdf });
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="pal" role="dialog" aria-modal="true" aria-label={tr(lang, "scannerTitle")} onClick={onClose}>
      <div className="card" style={{ width: "min(560px, 100%)", maxHeight: "88vh", overflow: "auto", display: "grid", gap: 12 }} onClick={(e) => e.stopPropagation()}>
        <div className="acts" style={{ justifyContent: "space-between" }}>
          <div>
            <strong>{title}</strong>
            <div className="small muted">{pages.length} {pages.length === 1 ? "page" : "pages"}</div>
          </div>
          <button type="button" className="btn" onClick={onClose}>{tr(lang, "cancel")}</button>
        </div>

        <div className="acts" style={{ flexWrap: "wrap" }}>
          <label className="btn btn-primary" style={{ cursor: "pointer" }}>
            + {tr(lang, "addPage")}
            <input type="file" accept="image/*" capture="environment" multiple hidden onChange={(e) => { addFiles(e.target.files); e.target.value = ""; }} />
          </label>
          <label className="small" style={{ display: "flex", alignItems: "center", gap: 6 }}>
            <input type="checkbox" checked={enhance} onChange={(e) => setEnhance(e.target.checked)} /> {tr(lang, "enhance")}
          </label>
          <label className="small" style={{ display: "flex", alignItems: "center", gap: 6 }}>
            <input type="checkbox" checked={cropEdge} onChange={(e) => setCropEdge(e.target.checked)} /> {tr(lang, "cropEdge")}
          </label>
        </div>

        {!pages.length ? (
          <div className="empty" style={{ padding: "24px 12px" }}>
            <p className="muted">Tap "+ {tr(lang, "addPage")}" to snap one or more pages. Multi-page scans bundle into a single crisp PDF.</p>
          </div>
        ) : (
          <div style={{ display: "grid", gap: 12 }}>
            {pages.map((p, idx) => (
              <div key={p.id} style={{ border: "1px solid var(--color-rule)", borderRadius: 8, padding: 8, background: "#fff" }}>
                <div className="acts" style={{ justifyContent: "space-between", marginBottom: 6 }}>
                  <span className="small"><strong>Page {idx + 1}</strong></span>
                  <span className="acts">
                    <button type="button" className="btn" onClick={() => setPages((prev) => prev.map((x) => x.id === p.id ? { ...x, rot: (x.rot + 90) % 360 } : x))}>
                      {tr(lang, "rotate")}
                    </button>
                    <button type="button" className="btn" onClick={() => setPages((prev) => prev.filter((x) => x.id !== p.id))}>✕</button>
                  </span>
                </div>
                {previewUrls[p.id] && <img src={previewUrls[p.id]} alt={`Scanned page ${idx + 1}`} style={{ width: "100%", maxHeight: 320, objectFit: "contain", borderRadius: 4, background: "#f8fafc" }} />}
              </div>
            ))}
          </div>
        )}

        <div className="acts" style={{ justifyContent: "flex-end" }}>
          <button type="button" className="btn btn-primary" disabled={!pages.length || busy} onClick={saveScan}>
            {busy ? "Building…" : `${tr(lang, "uploadScan")}${pages.length > 1 ? ` (${pages.length}p PDF)` : ""}`}
          </button>
        </div>
      </div>
    </div>
  );
}
