import { common, get } from './adapter.mjs';

export const meta = { ...common, id: 'github.repo', effect: 'read' };
export const reads = ({ resource }) => [get(resource, 'result', 'repo', '')];
