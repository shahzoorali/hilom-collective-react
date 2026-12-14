/**
 * The amount box for a pay-what-you-want price — event plans and group classes.
 *
 * Presets and a free-entry field together: the buttons are what most people
 * use, the box is what makes the offer honest. The minimum is stated up front
 * rather than enforced silently on submit.
 *
 * Nothing here is authoritative — the server and the database row lock both
 * re-check the floor.
 *
 * Visitors can type in pesos or US dollars (₱ / $ switch). Whatever they type,
 * `value` handed to the parent is always pesos — that is what is charged — and
 * the other currency is shown live under the box at today's rate.
 */
import { useState } from 'react';
import { money } from './Layout';
import {
  centavosToUsdCents,
  formatUsdCents,
  phpPerUsd,
  usdToCentavos,
  useViewerCurrency,
  type ViewerCurrency,
} from '../lib/currency';

/** Pesos typed into the box → centavos, or null while it is empty. */
export function pesoInputToCentavos(value: string): number | null {
  return value.trim() === '' ? null : Math.round(Number(value) * 100);
}

export function isValidAmount(centavos: number | null, floorCentavos: number): boolean {
  return centavos !== null && Number.isFinite(centavos) && centavos >= floorCentavos;
}

export default function AmountChooser({
  suggestedCentavos,
  currency,
  value,
  onChange,
  floorCentavos,
  valid,
}: {
  suggestedCentavos?: number[] | null;
  currency: string;
  value: string;
  onChange: (next: string) => void;
  floorCentavos: number;
  valid: boolean;
}) {
  const viewer = useViewerCurrency();
  const convertible = currency === 'PHP';
  const [inputIn, setInputIn] = useState<ViewerCurrency>(convertible ? viewer : 'PHP');
  const [usdText, setUsdText] = useState('');
  const inUsd = convertible && inputIn === 'USD';

  const presets = (suggestedCentavos ?? []).filter((c) => c >= floorCentavos);
  // Whole amounts lose the ".00" so a preset click leaves "100" in the field.
  const toPesoString = (centavos: number) =>
    centavos % 100 === 0 ? String(centavos / 100) : (centavos / 100).toFixed(2);

  const typed = value.trim();
  const showError = typed !== '' && !valid;
  const centavos = typed === '' ? null : Math.round(Number(typed) * 100);

  const usdLabel = (c: number) => formatUsdCents(centavosToUsdCents(c));
  // Rounded up so typing exactly the shown USD minimum converts to >= the peso floor.
  const floorUsdCents = Math.ceil(floorCentavos / phpPerUsd());
  /** Both currencies for a fixed amount: "₱500.00 (≈ US$8.62)". */
  const bothFloor = (c: number) => (convertible ? `${money(c, currency)} (≈ ${formatUsdCents(floorUsdCents)})` : money(c, currency));

  const pickPreset = (c: number) => {
    onChange(toPesoString(c));
    setUsdText((centavosToUsdCents(c) / 100).toFixed(2));
  };

  const typeUsd = (text: string) => {
    setUsdText(text);
    const n = Number(text);
    onChange(text.trim() === '' || !Number.isFinite(n) ? '' : toPesoString(usdToCentavos(n)));
  };

  const switchTo = (next: ViewerCurrency) => {
    if (next === inputIn) return;
    if (next === 'USD' && centavos !== null && Number.isFinite(centavos)) {
      setUsdText((centavosToUsdCents(centavos) / 100).toFixed(2));
    }
    setInputIn(next);
  };

  return (
    <div className="field" style={{ display: 'grid', gap: 8 }}>
      <span style={{ fontWeight: 600 }}>How much would you like to pay?</span>
      <span className="small muted" style={{ marginTop: -4 }}>
        This class is donation-based — you choose the amount. Minimum{' '}
        {bothFloor(floorCentavos)}.
      </span>

      {presets.length > 0 && (
        <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
          {presets.map((centavos) => {
            const asString = toPesoString(centavos);
            return (
              <button
                key={centavos}
                type="button"
                className={typed === asString ? 'btn btn-small' : 'btn btn-secondary btn-small'}
                onClick={() => pickPreset(centavos)}
              >
                {inUsd ? usdLabel(centavos) : money(centavos, currency)}
              </button>
            );
          })}
        </div>
      )}

      <label style={{ display: 'grid', gap: 4 }}>
        <span className="small muted">Or enter your own amount</span>
        <div className="row" style={{ gap: 8, alignItems: 'center' }}>
          {convertible && (
            <div role="group" aria-label="Currency to type in" className="row" style={{ gap: 4 }}>
              {(['PHP', 'USD'] as const).map((c) => (
                <button
                  key={c}
                  type="button"
                  aria-pressed={inputIn === c}
                  className={inputIn === c ? 'btn btn-small' : 'btn btn-secondary btn-small'}
                  onClick={() => switchTo(c)}
                >
                  {c === 'PHP' ? '₱ PHP' : '$ USD'}
                </button>
              ))}
            </div>
          )}
          <input
            style={{ flex: 1 }}
            type="number"
            inputMode="decimal"
            min={inUsd ? floorUsdCents / 100 : floorCentavos / 100}
            step="0.01"
            value={inUsd ? (typed === '' ? '' : usdText) : value}
            onChange={(e) => (inUsd ? typeUsd(e.target.value) : onChange(e.target.value))}
            placeholder={inUsd ? (floorUsdCents / 100).toFixed(2) : toPesoString(floorCentavos)}
            aria-label={`Amount in ${inUsd ? 'USD' : currency}`}
            aria-invalid={showError || undefined}
          />
        </div>
      </label>

      {convertible && centavos !== null && Number.isFinite(centavos) && centavos > 0 && (
        <span className="small muted" aria-live="polite">
          {inUsd ? (
            <>
              ≈ <strong>{money(centavos, currency)}</strong> — this peso amount is what you'll be charged.
            </>
          ) : (
            <>≈ {usdLabel(centavos)}</>
          )}
        </span>
      )}

      {showError && (
        <span className="small" style={{ color: 'var(--error, #a33)' }}>
          Please enter at least {bothFloor(floorCentavos)}.
        </span>
      )}
    </div>
  );
}
