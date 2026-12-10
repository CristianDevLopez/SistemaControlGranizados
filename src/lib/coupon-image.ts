import QRCode from 'qrcode';

export async function couponImage(code: string, greeting: string, benefit: string, expiry: string) {
  const qr = document.createElement('canvas');
  const qrOptions = { width: 432, margin: 4, errorCorrectionLevel: 'M' } as const;
  await QRCode.toCanvas(qr, code, qrOptions);

  const canvas = document.createElement('canvas');
  const context = canvas.getContext('2d');
  if (!context) throw new Error('No se pudo dibujar el QR.');

  const width = 720;
  const wrap = (value: string, font: string) => {
    context.font = font;
    const lines: string[] = [];
    let line = '';
    for (const word of value.split(/\s+/u)) {
      const candidate = line ? line + ' ' + word : word;
      if (context.measureText(candidate).width <= width - 96) {
        line = candidate;
        continue;
      }
      if (line) lines.push(line);
      line = '';
      for (const character of word) {
        if (context.measureText(line + character).width > width - 96) {
          lines.push(line);
          line = '';
        }
        line += character;
      }
    }
    if (line) lines.push(line);
    return lines;
  };

  const font = '30px system-ui, sans-serif';
  const greetings = wrap(greeting, font);
  const benefits = wrap(benefit, font);
  canvas.width = width;
  canvas.height = 734 + (greetings.length + benefits.length) * 42;
  context.fillStyle = '#fff';
  context.fillRect(0, 0, width, canvas.height);
  context.fillStyle = '#142c29';
  context.textAlign = 'center';
  context.font = 'bold 40px system-ui, sans-serif';
  context.fillText("Dexter's Granizados", width / 2, 68);

  let y = 126;
  context.font = font;
  for (const line of greetings) {
    context.fillText(line, width / 2, y);
    y += 42;
  }
  const qrX = (width - qr.width) / 2;
  const qrY = y;
  context.drawImage(qr, qrX, qrY);
  y += qr.height + 36;
  context.font = 'bold 38px system-ui, sans-serif';
  context.fillText(code, width / 2, y);
  y += 55;
  context.font = font;
  for (const line of benefits) {
    context.fillText(line, width / 2, y);
    y += 42;
  }
  context.fillText('Vence ' + expiry, width / 2, y + 12);

  const reader = await Promise.all([import('@zxing/browser'), import('@zxing/library')]).catch(
    () => undefined,
  );
  if (reader) {
    const [{ BrowserQRCodeReader }, { DecodeHintType }] = reader;
    const scanner = new BrowserQRCodeReader();
    const thoroughScanner = new BrowserQRCodeReader(new Map([[DecodeHintType.TRY_HARDER, true]]));
    const readable = () => {
      try {
        return (
          scanner.decodeFromCanvas(canvas).getText() === code &&
          thoroughScanner.decodeFromCanvas(canvas).getText() === code
        );
      } catch {
        return false;
      }
    };
    // The scanner may pick a pattern inside the code as an alignment mark. Try another valid mask.
    if (!readable()) {
      const alternate = document.createElement('canvas');
      let matched = false;
      for (const maskPattern of [0, 1, 2, 3, 4, 5, 6, 7] as const) {
        await QRCode.toCanvas(alternate, code, { ...qrOptions, maskPattern });
        context.drawImage(alternate, qrX, qrY);
        if (readable()) {
          matched = true;
          break;
        }
      }
      if (!matched) context.drawImage(qr, qrX, qrY);
    }
  }

  return new Promise<File>((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (blob) resolve(new File([blob], 'cupon-' + code + '.png', { type: 'image/png' }));
      else reject(new Error('No se pudo guardar el QR.'));
    }, 'image/png');
  });
}
