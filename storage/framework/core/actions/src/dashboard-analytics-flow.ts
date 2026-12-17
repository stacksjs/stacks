import { flowchartDiagram } from '@ts-charts/plot'

export function dashboardAnalyticsFlow(): string {
  const blue = { fill: '#eaf3ff', stroke: '#7baaf0', color: '#163d79' }
  const green = { fill: '#eaf8f0', stroke: '#72b995', color: '#155338' }
  const svg = flowchartDiagram({
    idPrefix: 'dashboard-analytics-flow',
    accessibleTitle: 'How request analytics works',
    description: 'Recorded application requests produce response times and error rates. Page requests also count toward page views and unique visitors.',
    direction: 'right',
    edgeColor: '#5287c9',
    edgeLabelColor: '#33587d',
    edgeLabelBackground: '#fff',
    nodes: [
      { id: 'requests', label: 'Application requests', shape: 'stadium', style: blue },
      { id: 'records', label: 'Request records', shape: 'database', style: blue },
      { id: 'traffic', label: 'Page views and visitors', shape: 'rounded', style: green },
      { id: 'performance', label: 'Response time and error rate', shape: 'rounded', style: green },
    ],
    edges: [
      { from: 'requests', to: 'records' },
      { from: 'records', to: 'traffic', label: 'Page<br/>requests' },
      { from: 'records', to: 'performance', label: 'All requests' },
    ],
  })
  if (!svg)
    throw new Error('Could not render the request analytics flowchart.')
  // Split the database cylinder's lower top-rim arc into a separate stroke-only
  // path so nonzero fill winding does not punch a transparent hole in the cap.
  const fixedCylinder = svg.replace(
    /(<path\b[^>]*\bd="M\s*[\d.]+\s+[\d.]+a[\d.\s-]+v[\d.]+a[\d.\s-]+z)\s+(M\s*[\d.]+\s+[\d.]+a[\d.\s-]+)"\s*\/>/,
    '$1"/><path class="diagram-cylinder-rim" fill="none" stroke="#7baaf0" stroke-width="1.5" d="$2"/>',
  )
  return fixedCylinder.replace('</svg>', `<style>
    :root { color-scheme: light dark; }
    [data-node-id="requests"] rect,
    [data-node-id="records"] path:first-of-type { fill: light-dark(#eaf3ff, #17253a); stroke: light-dark(#7baaf0, #4f86d6); }
    .diagram-cylinder-rim { stroke: light-dark(#7baaf0, #4f86d6); }
    [data-node-id="requests"] text,
    [data-node-id="records"] text { fill: light-dark(#163d79, #dbeafe); }
    [data-node-id="traffic"] rect,
    [data-node-id="performance"] rect { fill: light-dark(#eaf8f0, #122d22); stroke: light-dark(#72b995, #3d9970); }
    [data-node-id="traffic"] text,
    [data-node-id="performance"] text { fill: light-dark(#155338, #d1fae5); }
    .diagram-edge-label { fill: light-dark(#33587d, #bad4f6); font-size: 12px; font-weight: 500; }
    g[paint-order="stroke"] { stroke: light-dark(#fff, #171717); stroke-width: 6; }
  </style></svg>`)
}
