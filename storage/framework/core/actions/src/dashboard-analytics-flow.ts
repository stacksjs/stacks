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
  return svg.replace('</svg>', `<style>
    :root { color-scheme: light dark; }
    .diagram-edge-label { fill: light-dark(#33587d, #bad4f6); }
    g[paint-order="stroke"] { stroke: light-dark(#fff, #1f1f1f); }
  </style></svg>`)
}
