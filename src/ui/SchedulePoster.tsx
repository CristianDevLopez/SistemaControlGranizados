import { useEffect, useState } from 'react';
import { downloadFile } from '../lib/export.ts';
import { schedulePosterFile, type PosterWeek } from '../lib/schedule-poster.ts';
import { Modal } from './components.tsx';

/** Cartel de la semana publicada, sin valores, para mandarlo al grupo. */
export function SchedulePoster({ week, onClose }: { week: PosterWeek; onClose: () => void }) {
  const [file, setFile] = useState<File>();
  const [url, setUrl] = useState('');
  const [feedback, setFeedback] = useState('');
  useEffect(() => {
    let alive = true;
    let href = '';
    schedulePosterFile(week).then(
      (created) => {
        if (!alive) return;
        href = URL.createObjectURL(created);
        setFile(created);
        setUrl(href);
      },
      (problem: Error) => alive && setFeedback(problem.message),
    );
    return () => {
      alive = false;
      if (href) URL.revokeObjectURL(href);
    };
  }, [week.week]);
  const share = async () => {
    if (!file) return;
    try {
      setFeedback('');
      if (navigator.canShare?.({ files: [file] }))
        await navigator.share({ files: [file], title: 'Turnos de la semana' });
      else {
        downloadFile(file, file.name, file.type);
        setFeedback('Imagen descargada. Adjúntala en el grupo.');
      }
    } catch (problem) {
      if ((problem as Error).name !== 'AbortError') setFeedback((problem as Error).message);
    }
  };
  return (
    <Modal title="Cartel para el grupo" onClose={onClose}>
      <div className="fields-form">
        <p className="plan-muted">Muestra la semana publicada, sin valores.</p>
        {url ? (
          <img className="plan-poster" src={url} alt="Cartel con los turnos de la semana" />
        ) : (
          <p>Preparando el cartel…</p>
        )}
        <div className="button-row">
          <button className="button primary" disabled={!file} onClick={() => void share()}>
            Compartir
          </button>
          <button
            className="button secondary"
            disabled={!file}
            onClick={() => file && downloadFile(file, file.name, file.type)}
          >
            Descargar imagen
          </button>
        </div>
        {feedback && <small role="status">{feedback}</small>}
      </div>
    </Modal>
  );
}
