/**
 * Shared DOM renderer for Top-K distraction suggestion checklists.
 * Used by both Onboarding and Settings > Sites.
 */

export function renderSuggestionList(
  containerEl,
  suggestions = [],
  { source = 'fallback', onSelectionChange = null } = {}
) {
  containerEl.replaceChildren();
  const rows = [];

  for (const item of Array.isArray(suggestions) ? suggestions : []) {
    const label = document.createElement('label');
    label.className = `suggestion-row${item.alreadyBlocked ? ' is-blocked' : ''}`;

    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.className = 'suggestion-check';
    checkbox.dataset.domain = item.domain;
    checkbox.dataset.prior = item.prior;
    checkbox.checked = item.alreadyBlocked ? true : Boolean(item.defaultChecked);
    checkbox.disabled = Boolean(item.alreadyBlocked);

    const main = document.createElement('div');
    main.className = 'suggestion-main';

    const titleLine = document.createElement('div');
    titleLine.className = 'suggestion-title-line';

    const domainEl = document.createElement('span');
    domainEl.className = 'suggestion-domain';
    domainEl.textContent = item.domain;
    titleLine.appendChild(domainEl);

    if (item.prior === 'dual-use') {
      const tag = document.createElement('span');
      tag.className = 'suggestion-tag suggestion-tag-dual';
      tag.textContent = 'AI filters dynamically';
      titleLine.appendChild(tag);
    }

    if (item.alreadyBlocked) {
      const tag = document.createElement('span');
      tag.className = 'suggestion-tag suggestion-tag-blocked';
      tag.textContent = 'Already blocked';
      titleLine.appendChild(tag);
    }

    const metaLine = document.createElement('div');
    metaLine.className = 'suggestion-meta tabular';
    const parts = [item.category || 'Entertainment'];
    if (source === 'history' && Number(item.visits) > 0) {
      const visits = Number(item.visits);
      parts.push(`${visits} ${visits === 1 ? 'visit' : 'visits'}`);
    }
    metaLine.textContent = parts.join(' · ');

    main.append(titleLine, metaLine);
    label.append(checkbox, main);
    containerEl.appendChild(label);

    rows.push({ item, checkbox });

    checkbox.addEventListener('change', () => {
      if (typeof onSelectionChange === 'function') {
        onSelectionChange(getSelectedDomains());
      }
    });
  }

  function getSelectedDomains() {
    return rows
      .filter((r) => !r.item.alreadyBlocked && r.checkbox.checked)
      .map((r) => r.item.domain);
  }

  function selectAllSelectable() {
    for (const r of rows) {
      if (!r.item.alreadyBlocked) {
        r.checkbox.checked = true;
      }
    }
    if (typeof onSelectionChange === 'function') {
      onSelectionChange(getSelectedDomains());
    }
  }

  function resetDefaults() {
    for (const r of rows) {
      if (!r.item.alreadyBlocked) {
        r.checkbox.checked = Boolean(r.item.defaultChecked);
      }
    }
    if (typeof onSelectionChange === 'function') {
      onSelectionChange(getSelectedDomains());
    }
  }

  if (typeof onSelectionChange === 'function') {
    onSelectionChange(getSelectedDomains());
  }

  return {
    getSelectedDomains,
    selectAllSelectable,
    resetDefaults
  };
}
