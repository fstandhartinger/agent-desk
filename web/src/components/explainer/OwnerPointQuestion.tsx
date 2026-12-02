import { useEffect, useRef, useState } from 'react';
import { api, errorMessage } from '../../lib/api';
import { assetUrl } from '../../lib/explainer';

export default function OwnerPointQuestion({ slug, pointId }: { slug: string; pointId: string }) {
  const [question, setQuestion] = useState('');
  const [answer, setAnswer] = useState('');
  const [error, setError] = useState('');
  const [pending, setPending] = useState(false);
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), []);

  async function ask() {
    if (pending || question.trim().length < 3) return;
    const controller = new AbortController();
    request.current = controller;
    setPending(true);
    setAnswer('');
    setError('');
    try {
      const result = await api<{ answer: string }>(assetUrl(slug, 'ask'), {
        method: 'POST', json: { question, pointId }, signal: controller.signal, cache: 'no-store',
      });
      setAnswer(result.answer);
    } catch (e) {
      if (!controller.signal.aborted) setError(errorMessage(e));
    } finally {
      if (!controller.signal.aborted) setPending(false);
    }
  }

  return (
    <form className="mt-4 space-y-3" onSubmit={(event) => { event.preventDefault(); void ask(); }}>
      <label className="block text-sm text-fg-2">
        Frage zu diesem Punkt
        <input autoFocus value={question} onChange={(event) => setQuestion(event.target.value)} maxLength={500}
          className="mt-1 w-full rounded-lg border border-white/10 bg-ink-900 px-3 py-2 text-fg" />
      </label>
      <button type="submit" disabled={pending || question.trim().length < 3} className="rounded-full bg-violet px-4 py-2 text-sm font-semibold text-white disabled:opacity-50">
        {pending ? 'Antwort wird geladen …' : 'Fragen'}
      </button>
      {answer && <p role="status" className="whitespace-pre-wrap text-sm text-fg-2">{answer}</p>}
      {error && <p role="alert" className="text-sm text-fg-2">{error}</p>}
    </form>
  );
}
