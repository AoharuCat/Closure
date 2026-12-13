/** Persisted only after main's exact selected-registration capability registration. */
export interface ChatgptPlanBinding {
  readonly protocol: 'chatgpt-plan';
  readonly keyId: string;
  readonly connectionId: string;
  readonly registrationId: string;
  readonly modelId: string;
}
export interface ChatgptPlanInherentBound extends ChatgptPlanBinding {
  readonly modelId: string;
  readonly outputLimit: 'provider-inherent';
  readonly capabilityVersion: 'openai-model-compare:2026-10-31:gpt-6.1-sol:v1';
  readonly capabilitySource: 'https://developers.openai.com/api/docs/models/compare';
}
