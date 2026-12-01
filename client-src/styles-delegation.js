export const DELEGATION_CSS = `
.dsh-acp-child { margin: 4px 0; min-width: 0; color: var(--dsw-alias-label-primary); container-type: inline-size; }
.dsh-acp-child-open { display: flex; align-items: center; gap: 10px; width: 100%; min-width: 0; height: 40px; padding: 4px 6px; border: 0; border-radius: 6px; background: transparent; color: inherit; text-align: left; cursor: pointer; font-family: inherit; font-size: 13px; font-weight: 400; line-height: 20px; white-space: nowrap; }
.dsh-acp-child-open:hover { background: var(--dsw-alias-interactive-bg-hover); }
.dsh-acp-child-open:focus-visible { outline: 2px solid var(--dsw-alias-label-primary); outline-offset: 2px; }
.dsh-acp-child-icon { display: inline-flex; align-items: center; justify-content: center; width: 16px; height: 16px; flex-shrink: 0; }
.dsh-acp-child-icon img { display: block; width: 16px; height: 16px; object-fit: contain; filter: brightness(0); }
html[data-ds-theme-source="dark"] .dsh-acp-child-icon img { filter: brightness(0) invert(1); }
.dsh-acp-child-identity { display: flex; flex-direction: column; justify-content: center; flex: 0 1 176px; min-width: 0; }
.dsh-acp-child-agent { overflow: hidden; text-overflow: ellipsis; font-weight: 500; line-height: 17px; }
.dsh-acp-child-model { min-width: 0; overflow: hidden; text-overflow: ellipsis; color: var(--dsw-alias-label-secondary); font-size: 11px; line-height: 14px; }
.dsh-acp-child-task { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; color: var(--dsw-alias-label-secondary); }
.dsh-acp-child-status { display: inline-flex; align-items: center; flex-shrink: 0; gap: 5px; color: var(--dsw-alias-label-secondary); font-size: 12px; }
.dsh-acp-child-elapsed { flex-shrink: 0; color: var(--dsw-alias-label-secondary); font-size: 12px; font-variant-numeric: tabular-nums; }
.dsh-acp-child[data-status="failed"] .dsh-acp-child-status, .dsh-acp-child[data-status="failed"] .dsh-acp-child-task { color: var(--dsw-alias-state-error-primary); }
.dsh-acp-child-open > svg { flex-shrink: 0; color: var(--dsw-alias-label-secondary); }
@container (max-width: 480px) {
  .dsh-acp-child-identity { flex: 1; }
  .dsh-acp-child-task, .dsh-acp-child-elapsed, .dsh-acp-child-open > svg { display: none; }
}
`;
