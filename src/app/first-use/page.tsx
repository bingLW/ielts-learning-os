/** v2.7.2 唯一首次使用向导；服务端加载并协调真实领域状态。 */

import { redirect } from 'next/navigation';
import { FirstUseWizard } from '@/components/first-use/FirstUseWizard';
import { getFirstUseContext } from '@/lib/services/firstUse';

export const dynamic = 'force-dynamic';

export default async function FirstUsePage() {
  const context = await getFirstUseContext();
  if (context.state.status === 'COMPLETED') redirect('/');
  return <FirstUseWizard context={context} />;
}
