/** Production engine: the admitted cytoscape@3.34.4 package, built-in renderer and layouts only. */
import cytoscape from 'cytoscape';
import type { CytoscapeFactory } from './cytoscapeAdapter';

export const cytoscapeFactory: CytoscapeFactory = (options) => cytoscape(options);
