import { bindDesktop } from './callDesktop';

const UNAVAILABLE = 'reranker-resources-unavailable';

export const readRerankerResources = bindDesktop('localMl', 'rerankerRead', UNAVAILABLE);
export const commandRerankerResources = bindDesktop('localMl', 'rerankerCommand', UNAVAILABLE);
export const onRerankerResourcesChanged = bindDesktop('localMl', 'rerankerOnChanged', UNAVAILABLE);
