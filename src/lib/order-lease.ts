import { useEffect, useState } from 'react';
import { api } from './api.ts';
export function useOrderLease(orderId: string | undefined, online: boolean, branchId: string | undefined) {
  const [lock, setLock] = useState<{ blocked: boolean; message: string }>({ blocked: false, message: '' });
  useEffect(() => {
    let active = true;
    setLock({ blocked: false, message: '' });
    if (!orderId || !online) return;
    const release = () => api('order-lease', { orderId, action: 'release' }).catch(() => {});
    const acquire = async () => {
      if (document.visibilityState !== 'visible') return;
      try {
        const lease = await api<{ allowed: boolean; owner?: string }>('order-lease', {
          orderId,
          action: 'acquire',
        });
        if (!active || document.visibilityState !== 'visible') {
          if (lease.allowed) await release();
          return;
        }
        setLock({
          blocked: !lease.allowed,
          message: lease.allowed
            ? ''
            : 'Este pedido lo está editando ' + (lease.owner ?? 'otro equipo') + '. Se muestra en consulta.',
        });
      } catch {
        if (active)
          setLock({
            blocked: true,
            message: 'No se pudo confirmar la edición del pedido. Reintentando conexión.',
          });
      }
    };
    void acquire();
    const timer = window.setInterval(() => void acquire(), 30000);
    const onVisibility = () => {
      if (document.visibilityState === 'visible') void acquire();
      else void release();
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      active = false;
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisibility);
      void release();
    };
  }, [orderId, online, branchId]);
  return lock;
}
