/**
 * @file src/pages/customer/pay/PayHistory.jsx
 * @description TEJAS Pay-1: FinGuard Pay history — money sent and received, newest first, like a UPI app
 *   (GET /customer-api/pay/activity?page&limit). A sent payment opens its full detail on the Transactions page.
 */
import { useState } from 'react';
import api from '../../../api/axios.js';
import { API_PATHS } from '../../../utils/constants.js';
import { useFetch } from '../../../hooks/useFetch.js';
import PageHeader from '../../../components/common/PageHeader.jsx';
import LoadError from '../../../components/common/LoadError.jsx';
import Pagination from '../../../components/common/Pagination.jsx';
import PayFrame from '../../../components/pay/PayFrame.jsx';
import ActivityRow from '../../../components/pay/ActivityRow.jsx';

const LIMIT = 20;

export default function PayHistory() {
  const [page, setPage] = useState(1);
  const { data, loading, error, reload } = useFetch(async (signal) => {
    const res = await api.get(API_PATHS.PAY.ACTIVITY, { params: { page, limit: LIMIT }, signal });
    return { items: res.data.data, pagination: res.data.pagination };
  }, [page]);

  return (
    <div>
      <PageHeader title="FinGuard Pay history" subtitle="Money you sent and received with FinGuard Pay." />
      <PayFrame screen="History" back="/customer/pay" backLabel="Back to FinGuard Pay">
        {error && !data ? (
          <LoadError message={`History: ${error}`} onRetry={reload} />
        ) : !data ? (
          <p className="text-sm text-gray-500">Loading…</p>
        ) : data.items.length === 0 ? (
          <p className="text-sm text-gray-600">No FinGuard Pay payments yet.</p>
        ) : (
          <>
            <ul className={`divide-y divide-gray-100 ${loading ? 'opacity-60' : ''}`} aria-busy={loading} data-testid="pay-history">
              {data.items.map((item) => <ActivityRow key={`${item.direction}-${item.upiRef}`} item={item} />)}
            </ul>
            <Pagination page={page} limit={LIMIT} total={data.pagination?.total ?? 0} onChange={setPage} />
          </>
        )}
      </PayFrame>
    </div>
  );
}
