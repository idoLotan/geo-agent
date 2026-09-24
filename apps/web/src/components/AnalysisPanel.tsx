import { useState } from 'react';
import type { Candidate, Constraint, Criterion, SuitabilityResult } from '@gis/shared';

interface CriteriaView {
  title: string;
  criteria: Criterion[];
  constraints: Constraint[];
}

const pct = (w: number) => `${Math.round(w * 100)}%`;

function formatRaw(c: Criterion, v: number) {
  if (c.spec.kind === 'catchment_sum') return Math.round(v).toLocaleString();
  if (c.spec.kind === 'distance_to_nearest') return `${Math.round(v).toLocaleString()} m`;
  return v >= (c.spec.minOverlapRatio ?? 0.5) ? 'Yes' : 'No';
}

export function CriteriaSection({ view }: { view: CriteriaView }) {
  return (
    <section className="card">
      <h3>Analysis criteria</h3>
      <table className="criteria">
        <tbody>
          {view.criteria.map((c) => (
            <tr key={c.id} title={c.rationale}>
              <td>{c.label}</td>
              <td className="bar-cell">
                <div className="bar">
                  <div style={{ width: pct(c.weight) }} />
                </div>
              </td>
              <td className="num">{pct(c.weight)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {view.constraints.length > 0 && (
        <details>
          <summary>{view.constraints.length} hard constraints</summary>
          <ul className="constraints">
            {view.constraints.map((k) => (
              <li key={k.id}>{k.label}</li>
            ))}
          </ul>
        </details>
      )}
    </section>
  );
}

function CandidateCard({ c, criteria, onZoom }: { c: Candidate; criteria: Criterion[]; onZoom(): void }) {
  return (
    <div className="candidate" onClick={onZoom} title="Zoom to this alternative">
      <div className="cand-head">
        <span className="cand-label">{c.label}</span>
        <span className="cand-score">{c.totalScore.toFixed(1)}</span>
        <span className="muted small">
          parcel {String(c.attributes.parcel_number ?? c.featureId)} · {c.areaSqm.toLocaleString()} m² · {String(c.attributes.land_use ?? '')}
        </span>
      </div>
      <div className="stack" title="Contribution of each criterion to the score">
        {c.scores.map((s, i) => (
          <div key={s.criterionId} className={`seg s${i}`} style={{ width: `${s.contribution}%` }} title={`${s.label}: ${s.contribution.toFixed(1)}`} />
        ))}
      </div>
      <table className="cand-metrics">
        <tbody>
          {c.scores.map((s, i) => {
            const crit = criteria.find((k) => k.id === s.criterionId)!;
            return (
              <tr key={s.criterionId}>
                <td>
                  <i className={`dot s${i}`} />
                  {s.label}
                </td>
                <td className="num">{formatRaw(crit, s.rawValue)}</td>
                <td className="num muted">{s.score.toFixed(0)}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

export function ResultsSection({ result, onZoom, onReport, reporting }: { result: SuitabilityResult; onZoom(c: Candidate): void; onReport(): void; reporting: boolean }) {
  const [open, setOpen] = useState(false);
  return (
    <section className="card">
      <div className="row">
        <h3>Results · {result.candidates.length} alternatives</h3>
        <button className="primary small-btn" onClick={onReport} disabled={reporting}>
          {reporting ? 'Generating…' : 'Generate report'}
        </button>
      </div>
      {result.candidates.map((c) => (
        <CandidateCard key={c.label} c={c} criteria={result.criteria} onZoom={() => onZoom(c)} />
      ))}
      <button className="link" onClick={() => setOpen(!open)}>
        {open ? '▾' : '▸'} How was this result calculated?
      </button>
      {open && (
        <div className="transparency">
          <p>
            <b>Layers used: {result.provenance.layersUsed.length}</b>
          </p>
          <ul className="mono">
            {result.provenance.layersUsed.map((l) => (
              <li key={l}>{l}</li>
            ))}
          </ul>
          <p>
            <b>Spatial operations</b> ({result.provenance.crs})
          </p>
          <ul className="mono">
            {result.provenance.operations.map((o) => (
              <li key={o}>{o}</li>
            ))}
          </ul>
          <p>
            <b>Steps</b>
          </p>
          <ol>
            {result.provenance.steps.map((s) => (
              <li key={s.step}>
                {s.description}
                {s.remainingCandidates !== undefined && <span className="muted"> → {s.remainingCandidates}</span>}
              </li>
            ))}
          </ol>
          <p className="muted small">
            Score = Σ weight × sub-score (0-100). Sub-scores are computed by a deterministic engine from PostGIS measurements; the AI chose the method and explains the result but
            never computes it. Analysis id: <code>{result.analysisId}</code>
          </p>
        </div>
      )}
    </section>
  );
}
