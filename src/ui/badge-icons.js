const SVG_NS = 'http://www.w3.org/2000/svg';

const TIER_PALETTES = Object.freeze({
  copper: { fill: '#9a5b32', stroke: '#7c4523', inner: '#fdf8f4' },
  brass: { fill: '#a16207', stroke: '#7c4a03', inner: '#fefcf3' },
  pine: { fill: '#b82962', stroke: '#8f1d4b', inner: '#fdf2f6' },
  steel: { fill: '#334155', stroke: '#1e293b', inner: '#f8fafc' },
  gold: { fill: '#a67c1e', stroke: '#7d5b10', inner: '#fffdf5' },
  obsidian: { fill: '#26131c', stroke: '#000000', inner: '#fdf2f6' }
});

const LOCKED_PALETTE = Object.freeze({
  fill: '#fdf2f6',
  stroke: '#dfb6c7',
  inner: '#cfa4b6'
});

function el(tag, attrs = {}) {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) {
    node.setAttribute(k, String(v));
  }
  return node;
}

/**
 * Renders a crisp architectural SVG medallion for a streak badge.
 * Uses pure createElementNS for strict MV3 CSP compliance.
 * @param {object} badge
 * @param {{ size?: number }} [options]
 * @returns {SVGSVGElement}
 */
export function createBadgeSvg(badge, options = {}) {
  const size = options.size || 44;
  const unlocked = Boolean(badge?.unlocked);
  const palette = unlocked
    ? (TIER_PALETTES[badge?.tier] || TIER_PALETTE_DEFAULT)
    : LOCKED_PALETTE;

  const svg = el('svg', {
    width: size,
    height: size,
    viewBox: '0 0 48 48',
    fill: 'none',
    'aria-hidden': 'true'
  });

  switch (badge?.id) {
    case 'day-1': {
      // Sharp diamond frame + centered square spark
      svg.append(
        el('polygon', {
          points: '24,3 45,24 24,45 3,24',
          fill: palette.fill,
          stroke: palette.stroke,
          'stroke-width': '1.6'
        }),
        el('rect', {
          x: '18.5',
          y: '18.5',
          width: '11',
          height: '11',
          fill: unlocked ? palette.inner : 'none',
          stroke: palette.inner,
          'stroke-width': '1.6'
        })
      );
      break;
    }

    case 'day-3': {
      // Sharp hexagonal seal + 3 stacked geometric chevrons
      svg.append(
        el('polygon', {
          points: '24,3 42,13.5 42,34.5 24,45 6,34.5 6,13.5',
          fill: palette.fill,
          stroke: palette.stroke,
          'stroke-width': '1.6'
        }),
        el('polyline', {
          points: '16,20 24,13 32,20',
          stroke: palette.inner,
          'stroke-width': '2',
          'stroke-linecap': 'square',
          'stroke-linejoin': 'miter'
        }),
        el('polyline', {
          points: '16,27 24,20 32,27',
          stroke: palette.inner,
          'stroke-width': '2',
          'stroke-linecap': 'square',
          'stroke-linejoin': 'miter'
        }),
        el('polyline', {
          points: '16,34 24,27 32,34',
          stroke: palette.inner,
          'stroke-width': '2',
          'stroke-linecap': 'square',
          'stroke-linejoin': 'miter'
        })
      );
      break;
    }

    case 'day-7': {
      // Sharp octagonal crest + 4-point compass star
      svg.append(
        el('polygon', {
          points: '15,4 33,4 44,15 44,33 33,44 15,44 4,33 4,15',
          fill: palette.fill,
          stroke: palette.stroke,
          'stroke-width': '1.6'
        }),
        el('polygon', {
          points: '24,11 27.5,20.5 37,24 27.5,27.5 24,37 20.5,27.5 11,24 20.5,20.5',
          fill: unlocked ? palette.inner : 'none',
          stroke: palette.inner,
          'stroke-width': '1.6'
        })
      );
      break;
    }

    case 'day-14': {
      // Sharp architectural shield + twin vertical pillars
      svg.append(
        el('polygon', {
          points: '8,5 40,5 40,28 24,44 8,28',
          fill: palette.fill,
          stroke: palette.stroke,
          'stroke-width': '1.6'
        }),
        el('rect', {
          x: '16',
          y: '13',
          width: '5',
          height: '18',
          fill: unlocked ? palette.inner : 'none',
          stroke: palette.inner,
          'stroke-width': '1.5'
        }),
        el('rect', {
          x: '27',
          y: '13',
          width: '5',
          height: '18',
          fill: unlocked ? palette.inner : 'none',
          stroke: palette.inner,
          'stroke-width': '1.5'
        })
      );
      break;
    }

    case 'day-30': {
      // Double-frame octagon + 8-point prism
      svg.append(
        el('polygon', {
          points: '15,4 33,4 44,15 44,33 33,44 15,44 4,33 4,15',
          fill: palette.fill,
          stroke: palette.stroke,
          'stroke-width': '1.6'
        }),
        el('polygon', {
          points: '17,8.5 31,8.5 39.5,17 39.5,31 31,39.5 17,39.5 8.5,31 8.5,17',
          fill: 'none',
          stroke: palette.inner,
          'stroke-width': '1.1',
          opacity: unlocked ? '0.65' : '0.8'
        }),
        el('polygon', {
          points: '24,13 26.8,19.8 33.6,17.2 31,24 35,29.5 28.2,29.5 24,35 19.8,29.5 13,29.5 17,24 14.4,17.2 21.2,19.8',
          fill: unlocked ? palette.inner : 'none',
          stroke: palette.inner,
          'stroke-width': '1.4'
        })
      );
      break;
    }

    case 'day-100':
    default: {
      // Monolithic double-border square crest + crown geometry
      svg.append(
        el('rect', {
          x: '4',
          y: '4',
          width: '40',
          height: '40',
          fill: palette.fill,
          stroke: palette.stroke,
          'stroke-width': '1.6'
        }),
        el('rect', {
          x: '8.5',
          y: '8.5',
          width: '31',
          height: '31',
          fill: 'none',
          stroke: palette.inner,
          'stroke-width': '1.1',
          opacity: unlocked ? '0.55' : '0.8'
        }),
        el('polygon', {
          points: '14,31 14,19 19.5,24 24,15 28.5,24 34,19 34,31',
          fill: unlocked ? palette.inner : 'none',
          stroke: palette.inner,
          'stroke-width': '1.6',
          'stroke-linejoin': 'miter'
        })
      );
      break;
    }
  }

  return svg;
}

const TIER_PALETTE_DEFAULT = TIER_PALETTES.pine;
