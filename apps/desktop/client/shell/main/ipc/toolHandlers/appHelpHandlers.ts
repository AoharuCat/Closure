import { queryAppHelp } from '../../help/appHelp';
import type { ToolHandler } from './types';

/** Static bundled app documentation only. No project locator or execution input is accepted. */
export const queryAppHelpHandler: ToolHandler = async ({ params }) => ({
  title: 'Application help',
  output: JSON.stringify(queryAppHelp(params)),
});
