/**
 * OpenAPI documents bundled into the Worker. To add your own, drop the file in
 * specs/ and add one line here; wrangler and vitest import *.yaml as text.
 */
import mockErp from '../specs/mock-erp.yaml';
import mockEdi from '../specs/mock-edi.yaml';

export const bundledSpecs: Record<string, string> = {
  'specs/mock-erp.yaml': mockErp,
  'specs/mock-edi.yaml': mockEdi,
};
