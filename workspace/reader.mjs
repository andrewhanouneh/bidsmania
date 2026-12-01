import * as pdfjs from "../analysis-assets/pdf.min.mjs";
const asset = name => new URL("../analysis-assets/" + name, import.meta.url).href;
pdfjs.GlobalWorkerOptions.workerSrc = asset("pdf.worker.min.mjs");

// Merge wrapped lines, but keep clause numbers and physically separated paragraphs apart.
function paragraphs(lines) {
  const result = [];
  let group = "", previous;
  for (const line of lines) {
    const numbered = /^(?:[•▪]|\d+[.)]\s|[A-Z][.)]\s)/.test(line.text);
    const separated = previous && (previous.height > line.height * 1.3 || line.y - previous.y > 1.85 * Math.max(previous.height,line.height) ||
      line.y < previous.y - previous.height || Math.abs(line.x - previous.x) > 5 * line.height);
    if (group && (numbered || separated || /[.!?]$/.test(group) && /^(?:[A-Z]|\d)/.test(line.text))) {
      result.push(group); group = "";
    }
    group += (group ? " " : "") + line.text;
    previous = line;
  }
  if (group) result.push(group);
  return result;
}
function nativeLines(items) {
  const lines = [];
  for (const item of items) {
    const text = item.str?.trim();
    if (!text) continue;
    const x = item.transform[4], y = -item.transform[5], height = Math.max(1,item.height);
    const prev = lines.at(-1);
    if (prev && Math.abs(prev.y-y) < height*.4 && x >= prev.x && x-prev.end < 4*height) {
      prev.text += " " + text; prev.end = x + item.width;
    } else lines.push({text,x,y,height,end:x+item.width});
  }
  return lines;
}
export async function readAddendum(blob, progress, stillOpen, keepLines=false) {
  const loading = pdfjs.getDocument({data:new Uint8Array(await blob.arrayBuffer()),isEvalSupported:false,
    useSystemFonts:true,cMapUrl:asset("cmaps/"),cMapPacked:true,standardFontDataUrl:asset("standard_fonts/"),wasmUrl:asset("wasm/")});
  const locked = new Promise((_,reject) => { loading.onPassword = () => reject(Error("Unlock the PDF and attach a readable copy.")); });
  const pages = [];
  let ocr;
  try {
    const pdf = await Promise.race([loading.promise,locked]);
    for (let number=1; number<=pdf.numPages; number++) {
      if (!stillOpen()) throw Error("Analysis cancelled.");
      progress("Reading page " + number + " of " + pdf.numPages);
      const page = await pdf.getPage(number);
      let lines = nativeLines((await page.getTextContent()).items);
      let method = "PDF text";
      const native = lines.map(l=>l.text).join(" ");
      if (native.replace(/\s/g,"").length < 30 || lines.length < 3 && native.length < 150) {
        progress("Recognizing text on page " + number + " of " + pdf.numPages);
        if (!ocr) {
          const {default:Tesseract} = await import("../analysis-assets/tesseract.esm.min.js");
          ocr = await Tesseract.createWorker("eng",1,{workerPath:asset("worker.min.js"),corePath:asset(""),langPath:asset("")});
        }
        const view = page.getViewport({scale:1});
        const scale = Math.min(2.5,3200/Math.max(view.width,view.height));
        const viewport = page.getViewport({scale});
        const canvas = document.createElement("canvas");
        canvas.width = Math.ceil(viewport.width); canvas.height = Math.ceil(viewport.height);
        await page.render({canvas,canvasContext:canvas.getContext("2d"),viewport}).promise;
        const {data} = await ocr.recognize(canvas,{}, {blocks:true,text:true});
        const scanned = (data.blocks || []).flatMap(b=>b.paragraphs.flatMap(p=>p.lines.map(l=>({
          text:l.text.trim(),x:l.bbox.x0,y:l.bbox.y0,height:Math.max(1,l.bbox.y1-l.bbox.y0)})))).filter(l=>l.text);
        if (scanned.length && (native.length < 30 || scanned.map(x=>x.text).join(" ").length > native.length)) {
          lines=scanned; method="OCR";
        }
        canvas.width=canvas.height=0;
      }
      pages.push({number,method,passages:keepLines?lines.map(l=>l.text):paragraphs(lines)});
      page.cleanup();
    }
    return pages;
  } finally {
    try { if (ocr) await ocr.terminate(); } finally { await loading.destroy(); }
  }
}
