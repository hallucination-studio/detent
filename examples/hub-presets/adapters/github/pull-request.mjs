import { common, prNumber, pull } from './adapter.mjs';

export const meta = { ...common, id: 'github.pull-request', effect: 'read', input: { prNumber } };
export const reads = ({ resource }) => [pull(resource)];
