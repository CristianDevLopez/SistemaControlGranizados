import {
  personPalette,
  rangeLabel,
  shiftSpan,
  timeLabel,
  clock,
  weekdayIndex,
  type OwnWeek,
} from '../domain/payroll-plan.ts';

/** Semana publicada tal como la ve cualquiera del grupo: nombres y horas, sin valores. */
export type PosterWeek = Pick<OwnWeek, 'week' | 'days' | 'colors'>;

const WIDTH = 1080;
const PAD = 48;
const LABEL = 150;
const TRACK = WIDTH - PAD * 2 - LABEL - 16;
const BAR = 54;
const GAP = 8;
const months = [
  'enero',
  'febrero',
  'marzo',
  'abril',
  'mayo',
  'junio',
  'julio',
  'agosto',
  'septiembre',
  'octubre',
  'noviembre',
  'diciembre',
];
const shortDays = ['Lun', 'Mar', 'Mié', 'Jue', 'Vie', 'Sáb', 'Dom'];
const longDays = ['lunes', 'martes', 'miércoles', 'jueves', 'viernes', 'sábado', 'domingo'];
const rim = { morning: '#f0a202', night: '#1f3c88' };
const heading = (size: number) => `800 ${size}px Manrope, 'DM Sans', Arial, sans-serif`;
const body = (size: number, weight = 700) => `${weight} ${size}px 'DM Sans', Arial, sans-serif`;

const dayText = (date: string) =>
  longDays[weekdayIndex(date)] + ' ' + Number(date.slice(8)) + ' de ' + months[Number(date.slice(5, 7)) - 1];

function rounded(context: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number) {
  context.beginPath();
  context.moveTo(x + r, y);
  context.arcTo(x + w, y, x + w, y + h, r);
  context.arcTo(x + w, y + h, x, y + h, r);
  context.arcTo(x, y + h, x, y, r);
  context.arcTo(x, y, x + w, y, r);
  context.closePath();
}

/** Dibuja el cartel de la semana para mandarlo al grupo. */
export function drawSchedulePoster(data: PosterWeek): HTMLCanvasElement {
  const spans = data.days.flatMap((day) => (day.closed ? [] : day.shifts.map(shiftSpan)));
  const from = Math.floor(Math.min(780, ...spans.map((span) => span[0])) / 60) * 60;
  const to = Math.ceil(Math.max(1530, ...spans.map((span) => span[1])) / 60) * 60;
  const x = (value: number) => PAD + LABEL + 16 + ((value - from) / (to - from)) * TRACK;
  const rowHeight = (day: PosterWeek['days'][number]) =>
    24 + Math.max(1, day.closed ? 1 : day.shifts.length) * (BAR + GAP);
  const top = 214 + 66 + 44;
  const height = top + data.days.reduce((sum, day) => sum + rowHeight(day), 0) + 120;

  const canvas = document.createElement('canvas');
  canvas.width = WIDTH;
  canvas.height = height;
  const context = canvas.getContext('2d');
  if (!context) throw new Error('No se pudo dibujar el cartel.');
  context.fillStyle = '#fff';
  context.fillRect(0, 0, WIDTH, height);
  context.textBaseline = 'middle';

  context.fillStyle = '#d7263d';
  context.fillRect(0, 0, WIDTH, 214);
  context.fillStyle = '#fff';
  context.font = heading(64);
  context.fillText('Turnos de la semana', PAD, 92);
  context.font = body(27);
  context.fillText('Del ' + dayText(data.days[0].date) + ' al ' + dayText(data.days[6].date), PAD, 154);

  const people = new Map<string, { name: string; color: string }>();
  for (const day of data.days)
    for (const shift of day.shifts)
      people.set(shift.personId, {
        name: shift.name,
        color: data.colors[shift.personId] ?? personPalette[people.size % personPalette.length],
      });
  let legend = PAD;
  context.font = body(20);
  const chip = (draw: () => void, label: string) => {
    draw();
    context.fillStyle = '#3c3750';
    context.fillText(label, legend + 40, 214 + 40);
    legend += 40 + context.measureText(label).width + 28;
  };
  for (const person of people.values())
    chip(() => {
      context.fillStyle = person.color;
      rounded(context, legend, 214 + 30, 30, 20, 6);
      context.fill();
    }, person.name);
  for (const kind of ['morning', 'night'] as const)
    chip(
      () => {
        context.strokeStyle = rim[kind];
        context.lineWidth = 5;
        rounded(context, legend + 2.5, 214 + 32.5, 25, 15, 5);
        context.stroke();
      },
      kind === 'morning' ? 'Mañana' : 'Noche',
    );

  context.font = body(17);
  context.textAlign = 'center';
  for (let value = from; value <= to; value += 120) {
    context.fillStyle = '#6a6479';
    context.fillText(timeLabel(clock(value)), x(value), top - 18);
  }
  context.textAlign = 'left';

  let y = top;
  for (const day of data.days) {
    const h = rowHeight(day);
    context.fillStyle = '#efe8de';
    context.fillRect(PAD, y, WIDTH - PAD * 2, 1.5);
    for (let value = from; value <= to; value += 60) {
      context.fillStyle = '#f1ebe2';
      context.fillRect(x(value), y, 1, h);
    }
    context.fillStyle = '#1d1a2b';
    context.font = heading(38);
    context.fillText(shortDays[weekdayIndex(day.date)], PAD, y + 34);
    context.fillStyle = '#6a6479';
    context.font = body(20);
    context.fillText(
      Number(day.date.slice(8)) + ' ' + months[Number(day.date.slice(5, 7)) - 1].slice(0, 3),
      PAD,
      y + 66,
    );
    if (day.reason && !day.closed) {
      context.fillStyle = '#d7263d';
      context.font = body(17, 800);
      context.fillText(day.reason, PAD, y + 92);
    }
    if (day.closed) {
      context.fillStyle = '#c42b3c';
      rounded(context, x(from), y + 12, TRACK, BAR, 14);
      context.fill();
      context.fillStyle = '#fff';
      context.font = heading(26);
      context.textAlign = 'center';
      context.fillText(
        'No se abre' + (day.reason ? ' · ' + day.reason : ''),
        x(from) + TRACK / 2,
        y + 12 + BAR / 2,
      );
      context.textAlign = 'left';
    } else {
      const morning = day.shifts.filter((shift) => shift.kind === 'morning').map(shiftSpan);
      const night = day.shifts.filter((shift) => shift.kind === 'night').map(shiftSpan);
      for (const a of morning)
        for (const b of night) {
          const start = Math.max(a[0], b[0]);
          const end = Math.min(a[1], b[1]);
          if (end <= start) continue;
          context.fillStyle = '#fde3e7';
          context.fillRect(x(start), y + 2, x(end) - x(start), h - 4);
        }
      day.shifts.forEach((shift, index) => {
        const [start, end] = shiftSpan(shift);
        const left = x(start);
        const width = Math.max(40, x(end) - left);
        const barTop = y + 12 + index * (BAR + GAP);
        context.strokeStyle = rim[shift.kind];
        context.lineWidth = 5;
        rounded(context, left + 2.5, barTop + 2.5, width - 5, BAR - 5, 14);
        context.stroke();
        context.fillStyle = people.get(shift.personId)?.color ?? '#555';
        rounded(context, left + 7, barTop + 7, width - 14, BAR - 14, 9);
        context.fill();
        context.save();
        context.beginPath();
        context.rect(left + 7, barTop, width - 14, BAR);
        context.clip();
        context.fillStyle = '#fff';
        context.font = heading(24);
        context.fillText(shift.name, left + 20, barTop + BAR / 2);
        const range = rangeLabel(shift);
        context.font = body(18);
        const room = width - 40 - context.measureText(range).width;
        context.font = heading(24);
        if (room > context.measureText(shift.name).width + 16) {
          context.font = body(18);
          context.textAlign = 'right';
          context.fillText(range, left + width - 20, barTop + BAR / 2);
          context.textAlign = 'left';
        }
        context.restore();
      });
    }
    y += h;
  }
  context.fillStyle = '#efe8de';
  context.fillRect(PAD, y, WIDTH - PAD * 2, 1.5);
  context.fillStyle = '#fdebee';
  rounded(context, PAD, y + 28, WIDTH - PAD * 2, 64, 16);
  context.fill();
  context.fillStyle = '#5a1220';
  context.font = body(20);
  context.fillText('La franja rosada es el relevo entre el turno de mañana y el de noche.', PAD + 24, y + 60);
  return canvas;
}

export async function schedulePosterFile(data: PosterWeek) {
  await document.fonts?.ready;
  const canvas = drawSchedulePoster(data);
  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'));
  if (!blob) throw new Error('No se pudo crear la imagen del cartel.');
  return new File([blob], 'turnos-' + data.week + '.png', { type: 'image/png' });
}
