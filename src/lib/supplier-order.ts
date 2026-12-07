import { zipSync } from 'fflate';
export interface SupplierOrder {
  supplier: string;
  day: string;
  note: string;
  items: { name: string; quantity: number; unit: string; bagsPerBox?: number }[];
}
export function supplierDocuments(
  rows: { id?: string; name: string; quantity: number; unit: string; supplierId: string }[],
  suppliers: { id: string; name: string }[],
  selected: string,
  day: string,
  note: string,
  bagsPerBox?: number,
): SupplierOrder[] {
  const positive = rows.filter((r) => r.quantity > 0 && (!selected || r.supplierId === selected));
  if (positive.some((r) => !suppliers.some((s) => s.id === r.supplierId)))
    throw new Error('Asigna un proveedor en Configuración a los artículos del pedido.');
  return suppliers.flatMap((s) => {
    const items = positive
      .filter((r) => r.supplierId === s.id)
      .map(({ id, name, quantity, unit }) => ({
        name,
        quantity,
        unit,
        ...(s.id === 'frolix' && id?.startsWith('sealed_bag:') && bagsPerBox ? { bagsPerBox } : {}),
      }));
    return items.length ? [{ supplier: s.name, day, note: note.trim(), items }] : [];
  });
}

export function supplierOrderAmounts(doc: SupplierOrder) {
  const totals = new Map<string, number>();
  const number = (n: number) => n.toLocaleString('es-CO');
  function format(unit: string, quantity: number) {
    if (unit === 'cajas') return number(quantity) + (quantity === 1 ? ' caja' : ' cajas');
    if (unit === 'bolsas') return number(quantity) + (quantity === 1 ? ' bolsa' : ' bolsas');
    return number(quantity) + ' ' + unit;
  }
  const amounts = doc.items.map((item) => {
    const parts: [string, number][] = item.bagsPerBox
      ? [
          ['cajas', Math.floor(item.quantity / item.bagsPerBox)],
          ['bolsas', item.quantity % item.bagsPerBox],
        ]
      : [[item.unit, item.quantity]];
    return parts
      .filter(([, quantity]) => quantity > 0)
      .map(([unit, quantity]) => {
        totals.set(unit, (totals.get(unit) ?? 0) + quantity);
        return format(unit, quantity);
      })
      .join(' y ');
  });
  return { amounts, total: [...totals].map(([unit, quantity]) => format(unit, quantity)).join(' · ') };
}

function drawOrder(doc: SupplierOrder) {
  const canvas = document.createElement('canvas'),
    ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('El navegador no pudo preparar el documento.');
  const width = 680,
    margin = 38;
  const lines: {
    text: string;
    x: number;
    y: number;
    size: number;
    bold: boolean;
    color: string;
    right: boolean;
  }[] = [];
  const font = (size: number, bold: boolean) => (bold ? '600 ' : '400 ') + size + 'px Arial, sans-serif';
  let y = 58;
  function line(text: string, size: number, bold = false, color = '#182b2a', right = false) {
    lines.push({ text, x: right ? width - margin : margin, y, size, bold, color, right });
  }
  function wrapped(text: string, max: number, size: number, bold = false, color = '#182b2a') {
    ctx!.font = font(size, bold);
    let current = '';
    for (const word of text.split(/\s+/)) {
      if (current && ctx!.measureText(current + ' ' + word).width > max) {
        line(current, size, bold, color);
        y += size * 1.4;
        current = '';
      }
      // Keep even long catalog names and notes within the page.
      for (const ch of (current ? ' ' : '') + word) {
        if (ctx!.measureText(current + ch).width > max && current) {
          line(current, size, bold, color);
          y += size * 1.4;
          current = '';
        }
        current += ch;
      }
    }
    line(current, size, bold, color);
    y += size * 1.4;
  }
  line('Dexter’s Granizados', 22, true, '#176255');
  y += 52;
  wrapped('Pedido para ' + doc.supplier, width - margin * 2, 34, true);
  line(
    new Intl.DateTimeFormat('es-CO', { dateStyle: 'long', timeZone: 'UTC' }).format(
      new Date(doc.day + 'T12:00:00Z'),
    ),
    20,
  );
  y += 58;
  line('Artículo', 18, true);
  line('Cantidad', 18, true, '#182b2a', true);
  y += 34;
  const rules: number[] = [y - 22];
  const { amounts, total } = supplierOrderAmounts(doc);
  for (const [index, item] of doc.items.entries()) {
    const amount = amounts[index];
    ctx.font = font(21, true);
    const amountWidth = ctx.measureText(amount).width;
    line(amount, 21, true, '#182b2a', true);
    wrapped(item.name, Math.max(160, width - margin * 2 - amountWidth - 20), 22);
    y += 15;
    rules.push(y - 23);
  }
  y += 12;
  wrapped('Total · ' + total, width - margin * 2, 22, true);
  if (doc.note) {
    y += 20;
    wrapped(doc.note, width - margin * 2, 21);
  }
  const height = Math.ceil(Math.max(420, y + 28));
  const scale = Math.min(2, 16000 / height, Math.sqrt(16000000 / (width * height)));
  canvas.width = Math.ceil(width * scale);
  canvas.height = Math.ceil(height * scale);
  ctx.scale(scale, scale);
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, width, height);
  ctx.strokeStyle = '#cedbd8';
  for (const at of rules) {
    ctx.beginPath();
    ctx.moveTo(margin, at);
    ctx.lineTo(width - margin, at);
    ctx.stroke();
  }
  for (const l of lines) {
    ctx.font = font(l.size, l.bold);
    ctx.fillStyle = l.color;
    ctx.textAlign = l.right ? 'right' : 'left';
    ctx.fillText(l.text, l.x, l.y);
  }
  return { canvas, width, height, lines, rules, margin };
}

export async function orderFile(doc: SupplierOrder, format: 'png' | 'pdf') {
  const { canvas, width, height, lines, rules, margin } = drawOrder(doc);
  const png = () =>
    new Promise<Blob>((resolve, reject) =>
      canvas.toBlob(
        (blob) => (blob ? resolve(blob) : reject(new Error('No se pudo crear la imagen.'))),
        'image/png',
      ),
    );
  const name = 'Pedido - ' + doc.supplier.replace(/[^\p{L}\p{N} _-]/gu, '_') + ' - ' + doc.day;
  if (format === 'png') return new File([await png()], name + '.png', { type: 'image/png' });
  const { PDFDocument, StandardFonts, rgb } = await import('pdf-lib');
  const pdf = await PDFDocument.create();
  const page = pdf.addPage([width * 0.75, height * 0.75]);
  const normal = await pdf.embedFont(StandardFonts.Helvetica);
  const bold = await pdf.embedFont(StandardFonts.HelveticaBold);
  const supported = new Set(normal.getCharacterSet());
  if (lines.every((line) => Array.from(line.text).every((ch) => supported.has(ch.codePointAt(0)!)))) {
    for (const line of lines) {
      const font = line.bold ? bold : normal;
      const x = line.right ? line.x - font.widthOfTextAtSize(line.text, line.size) : line.x;
      page.drawText(line.text, {
        x: x * 0.75,
        y: (height - line.y) * 0.75,
        size: line.size * 0.75,
        font,
        color: rgb(
          parseInt(line.color.slice(1, 3), 16) / 255,
          parseInt(line.color.slice(3, 5), 16) / 255,
          parseInt(line.color.slice(5, 7), 16) / 255,
        ),
      });
    }
    for (const y of rules)
      page.drawLine({
        start: { x: margin * 0.75, y: (height - y) * 0.75 },
        end: { x: (width - margin) * 0.75, y: (height - y) * 0.75 },
        thickness: 0.6,
        color: rgb(0.81, 0.86, 0.85),
      });
  } else {
    const picture = await pdf.embedPng(await (await png()).arrayBuffer());
    page.drawImage(picture, { x: 0, y: 0, width: page.getWidth(), height: page.getHeight() });
  }
  pdf.setTitle('Pedido para ' + doc.supplier);
  return new File([new Uint8Array(await pdf.save()).buffer], name + '.pdf', { type: 'application/pdf' });
}
export async function downloadOrders(files: File[]) {
  let file = files[0];
  if (files.length > 1) {
    const entries = await Promise.all(
      files.map(
        async (f, i) => [String(i + 1) + ' - ' + f.name, new Uint8Array(await f.arrayBuffer())] as const,
      ),
    );
    file = new File(
      [new Uint8Array(zipSync(Object.fromEntries(entries), { level: 0 })).buffer],
      'Pedidos por proveedor.zip',
      { type: 'application/zip' },
    );
  }
  const url = URL.createObjectURL(file),
    anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = file.name;
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}
