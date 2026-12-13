import misakaLicense from '../../../../../../../LICENSES/misaka-0.18.5-Apache-2.0.txt?raw';
import neuroBookLicense from '../../../../../../../LICENSES/AGPL-3.0.txt?raw';
import langGraphLicense from '../../../../../../../LICENSES/reference-projects/langgraph-MIT.txt?raw';
import strandsLicense from '../../../../../../../LICENSES/reference-projects/strands-agents-Apache-2.0.txt?raw';
import strandsNotice from '../../../../../../../LICENSES/reference-projects/strands-agents-NOTICE.txt?raw';
import openAIAgentsLicense from '../../../../../../../LICENSES/reference-projects/openai-agents-sdk-MIT.txt?raw';
import graphlibLicense from '../../../../../../../LICENSES/reference-projects/graphlib-MIT.txt?raw';
import fantasyMapLicense from '../../../../../../../LICENSES/reference-projects/fantasy-map-generator-MIT.txt?raw';
import { agyPowertoolsLicense, borderBeamIosLicense } from './referenceLicenses';

/** Implementation references, curated from retained research; separate from dependencies. */
export const referenceCredits = [
  {
    id: 'reference:graphlib',
    name: 'dagrejs/graphlib',
    version: 'd649cb3',
    license: 'MIT',
    sourceUrl: 'https://github.com/dagrejs/graphlib/tree/d649cb32a827619da09959c89d8973aaf2370b4e',
    scope: 'references',
    descriptionKey: 'settings.creditsReferenceGraphlib',
    historicalVersionKnown: true,
    notices: [{ title: 'LICENSE · MIT', text: graphlibLicense }],
  },
  {
    id: 'reference:fantasy-map-generator',
    name: 'Fantasy Map Generator',
    version: '4305a1a',
    license: 'MIT',
    sourceUrl:
      'https://github.com/Azgaar/Fantasy-Map-Generator/tree/4305a1ab74515872db28b00f2f4f9c0c09f2a98c',
    scope: 'references',
    descriptionKey: 'settings.creditsReferenceFantasyMap',
    historicalVersionKnown: true,
    notices: [{ title: 'LICENSE · MIT', text: fantasyMapLicense }],
  },
  {
    id: 'reference:misaka-agent',
    name: 'Misaka-Agent',
    version: '0.19.29',
    license: 'Apache-2.0',
    sourceUrl: 'https://github.com/Luciole-Studio/Misaka-Agent/tree/a147716c',
    scope: 'references',
    descriptionKey: 'settings.creditsReferenceMisaka',
    historicalVersionKnown: true,
    // Provenance: LICENSES/native-runtime.MANIFEST.json, MR-0 inventory, and Stage 2 v0.19.29 (a147716c) clean-room TS reimplementation.
    notices: [{ title: 'LICENSE · Apache-2.0', text: misakaLicense }],
  },
  // Remaining references have explicit adoption records but no retained historical pin.
  // Current official license captures and adoption evidence: LICENSES/reference-projects/SOURCES.json.
  {
    id: 'reference:neurobook',
    name: 'NeuroBook',
    version: '',
    license: 'AGPL-3.0-only',
    sourceUrl: 'https://github.com/notnotype/neuro-book',
    scope: 'references',
    descriptionKey: 'settings.creditsReferenceNeuroBook',
    historicalVersionKnown: false,
    notices: [{ title: 'LICENSE · AGPL-3.0-only', text: neuroBookLicense }],
  },
  {
    id: 'reference:langgraph',
    name: 'LangGraph',
    version: '',
    license: 'MIT',
    sourceUrl: 'https://github.com/langchain-ai/langgraph',
    scope: 'references',
    descriptionKey: 'settings.creditsReferenceLangGraph',
    historicalVersionKnown: false,
    notices: [{ title: 'LICENSE · MIT', text: langGraphLicense }],
  },
  {
    id: 'reference:strands-agents',
    name: 'Strands Agents',
    version: '',
    license: 'Apache-2.0',
    sourceUrl: 'https://github.com/strands-agents/harness-sdk',
    scope: 'references',
    descriptionKey: 'settings.creditsReferenceStrands',
    historicalVersionKnown: false,
    notices: [
      { title: 'LICENSE · Apache-2.0', text: strandsLicense },
      { title: 'NOTICE', text: strandsNotice },
    ],
  },
  {
    id: 'reference:openai-agents-sdk',
    name: 'OpenAI Agents SDK',
    version: '',
    license: 'MIT',
    sourceUrl: 'https://github.com/openai/openai-agents-python',
    scope: 'references',
    descriptionKey: 'settings.creditsReferenceOpenAI',
    historicalVersionKnown: false,
    notices: [{ title: 'LICENSE · MIT', text: openAIAgentsLicense }],
  },
  {
    id: 'reference:border-beam-ios',
    name: 'ismnoiet/border-beam-ios',
    version: '',
    license: 'MIT',
    sourceUrl: 'https://github.com/ismnoiet/border-beam-ios',
    scope: 'references',
    descriptionKey: 'settings.creditsReferenceBorderBeamIos',
    historicalVersionKnown: false,
    notices: [{ title: 'LICENSE · MIT', text: borderBeamIosLicense }],
  },
  {
    id: 'reference:agy-powertools',
    name: 'WhiteBr1ck/agy-powertools',
    version: '2.15.5',
    license: 'MIT',
    sourceUrl: 'https://github.com/WhiteBr1ck/agy-powertools',
    scope: 'references',
    descriptionKey: 'settings.creditsReferenceAgyPowertools',
    historicalVersionKnown: true,
    notices: [{ title: 'LICENSE · MIT', text: agyPowertoolsLicense }],
  },
];
