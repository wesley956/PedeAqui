"use client";

import { useState } from "react";

type Props = {
  defaultChangeFor?: string;
  errorId?: string;
  inputClassName?: string;
  fieldClassName?: string;
  choicesClassName?: string;
  choiceClassName?: string;
  selectedClassName?: string;
};

function classes(...values: Array<string | undefined | false>) {
  return values.filter(Boolean).join(" ");
}

export function CashChangeFields({ defaultChangeFor = "", errorId, inputClassName, fieldClassName, choicesClassName, choiceClassName, selectedClassName }: Props) {
  const [needsChange, setNeedsChange] = useState(Boolean(defaultChangeFor || errorId));

  return <div className={fieldClassName}>
    <span>Precisa de troco?</span>
    <div className={choicesClassName} role="radiogroup" aria-label="Precisa de troco?">
      <label className={classes(choiceClassName, !needsChange && selectedClassName)}>
        <span><input type="radio" name="needsChange" value="no" checked={!needsChange} onChange={() => setNeedsChange(false)} /> <strong>Não preciso de troco</strong></span>
      </label>
      <label className={classes(choiceClassName, needsChange && selectedClassName)}>
        <span><input type="radio" name="needsChange" value="yes" checked={needsChange} onChange={() => setNeedsChange(true)} /> <strong>Preciso de troco</strong></span>
      </label>
    </div>
    {needsChange ? <label className={fieldClassName}><span>Troco para quanto?</span><input className={inputClassName} name="changeFor" inputMode="decimal" defaultValue={defaultChangeFor} placeholder="Ex.: 100,00" required aria-invalid={errorId ? true : undefined} aria-describedby={errorId} /></label> : <input type="hidden" name="changeFor" value="" />}
  </div>;
}
