import { useEffect, useState } from 'react'
import { useAuth } from '../../../shared/context/AuthContext.jsx'
import { useUiPreferences } from '../../../shared/context/UiPreferencesContext.jsx'
import { adminRequest } from '../../../shared/api/adminApi.js'
import {
  CheckIcon,
  CloseIcon,
  ConfirmDialog,
  MoreIcon,
  PageHeader,
  Pagination,
  SearchIcon,
  SlidersIcon,
  TableState,
} from '../../../shared/components/AdminUi.jsx'
import { useAutoDismiss } from '../../../shared/hooks/useAutoDismiss.js'
import '../../../shared/styles/admin.css'

export function UsersPage() {
  const { token, user, logout } = useAuth()
  const { t } = useUiPreferences()
  const [search, setSearch] = useState('')
  const [keyword, setKeyword] = useState('')
  const [role, setRole] = useState('ALL')
  const [status, setStatus] = useState('ALL')
  const [sort, setSort] = useState({ by: null, order: null })
  const [page, setPage] = useState(1)
  const [limit, setLimit] = useState(10)
  const [data, setData] = useState({ items: [], total: 0 })
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [refresh, setRefresh] = useState(0)
  const [target, setTarget] = useState(null)
  const [openActionId, setOpenActionId] = useState(null)
  const [phoneTarget, setPhoneTarget] = useState(null)
  const [targetEmail, setTargetEmail] = useState('')
  const [transferReason, setTransferReason] = useState('')
  const [ownershipVerified, setOwnershipVerified] = useState(false)
  const [previousOwnerNotified, setPreviousOwnerNotified] = useState(false)
  const [transferErrors, setTransferErrors] = useState({})
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState('')
  const noticeHover = useAutoDismiss(notice, setNotice)
  useEffect(() => {
    if (!openActionId) return undefined
    const closeOutside = (event) => {
      if (!event.target?.closest?.('.figma-user-action')) setOpenActionId(null)
    }
    const closeOnEscape = (event) => {
      if (event.key === 'Escape') {
        event.target?.closest?.('.figma-user-action')
          ?.querySelector('.figma-user-action-trigger')?.focus()
        setOpenActionId(null)
      }
    }
    document.addEventListener('pointerdown', closeOutside)
    document.addEventListener('keydown', closeOnEscape)
    return () => {
      document.removeEventListener('pointerdown', closeOutside)
      document.removeEventListener('keydown', closeOnEscape)
    }
  }, [openActionId])
  useEffect(() => {
    const id = setTimeout(() => {
      setKeyword(search.trim())
      setPage(1)
    }, 300)
    return () => clearTimeout(id)
  }, [search])
  useEffect(() => {
    const controller = new AbortController()
    const query = new URLSearchParams({
      search: keyword,
      role,
      status,
      page,
      limit,
    })
    if (sort.by) {
      query.set('sort_by', sort.by)
      query.set('sort_order', sort.order)
    }
    adminRequest(`/users?${query}`, token, { signal: controller.signal })
      .then((result) => {
        setData(result)
        setError('')
      })
      .catch((err) => {
        if (err.name !== 'AbortError') {
          setError(err.message)
          if (err.status === 401) logout()
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false)
      })
    return () => controller.abort()
  }, [token, keyword, role, status, sort, page, limit, refresh, logout])
  const changeFilter = (setter, value) => {
    setLoading(true)
    setPage(1)
    setter(value)
  }
  const toggleSort = (by) => {
    setLoading(true)
    setPage(1)
    setSort((current) => {
      if (current.by !== by) return { by, order: 'asc' }
      if (current.order === 'asc') return { by, order: 'desc' }
      return { by: null, order: null }
    })
  }
  async function toggleStatus() {
    setBusy(true)
    setError('')
    const next = target.status === 'LOCKED' ? 'ACTIVE' : 'LOCKED'
    try {
      await adminRequest(`/users/${target.id}/status`, token, {
        method: 'PATCH',
        body: { status: next },
      })
      setTarget(null)
      setNotice(next === 'LOCKED' ? 'User account locked.' : 'User account unlocked.')
      setLoading(true)
      setRefresh((value) => value + 1)
    } catch (err) {
      setError(err.message)
      if (err.status === 401) logout()
    } finally {
      setBusy(false)
    }
  }
  async function transferPhone() {
    const issues = {
      targetEmail: /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(targetEmail.trim())
        ? '' : t('Enter a valid receiving account email.'),
      reason: transferReason.trim().length >= 20 && transferReason.trim().length <= 1000
        ? '' : t('Describe how ownership was verified (20–1000 characters).'),
      verifiedOwnership: ownershipVerified
        ? '' : t('Confirm that you verified the recipient controls this phone number.'),
      previousOwnerNotified: previousOwnerNotified
        ? '' : t('Confirm that you notified the previous account owner.'),
    }
    if (Object.values(issues).some(Boolean)) {
      setTransferErrors(issues)
      setError('')
      return
    }
    setTransferErrors({})
    setBusy(true)
    setError('')
    try {
      await adminRequest(`/users/${phoneTarget.id}/transfer-phone`, token, {
        method: 'POST',
        body: {
          expectedPhone: phoneTarget.phone,
          targetEmail,
          reason: transferReason,
          verifiedOwnership: ownershipVerified,
          previousOwnerNotified,
        },
      })
      setPhoneTarget(null)
      setNotice(t('Phone transferred successfully.'))
      setLoading(true)
      setRefresh((value) => value + 1)
    } catch (err) {
      if (Object.keys(err.details ?? {}).length) {
        const messages = {
          targetEmail: t('Enter a valid receiving account email.'),
          reason: t('Describe how ownership was verified (20–1000 characters).'),
          verifiedOwnership: t('Confirm that you verified the recipient controls this phone number.'),
          previousOwnerNotified: t('Confirm that you notified the previous account owner.'),
        }
        setTransferErrors(Object.fromEntries(
          Object.entries(err.details).map(([field, message]) => [field, messages[field] ?? message])
        ))
        setError(Object.entries(err.details)
          .filter(([field]) => !messages[field])
          .map(([, message]) => message).join(' '))
      } else {
        setError(err.message)
      }
      if (err.status === 401) logout()
    } finally {
      setBusy(false)
    }
  }
  return (
    <main className="figma-admin-main">
      <PageHeader
        title="Users"
        subtitle={`${data.total.toLocaleString()} ${t('users total')}`}
        refreshing={loading}
        onRefresh={() => {
          setLoading(true)
          setRefresh((value) => value + 1)
        }}
      />
      <section className="figma-users-content">
        {notice && (
          <div className="figma-toast" role="status" {...noticeHover}>
            <CheckIcon />
            <span>{notice}</span>
            <button aria-label="Dismiss notification" onClick={() => setNotice('')}>
              <CloseIcon />
            </button>
          </div>
        )}
        <div className="figma-user-toolbar">
          <label className="figma-user-search">
            <SearchIcon />
            <input
              aria-label="Search users"
              placeholder={t('Search by name, email, phone...')}
              value={search}
              onChange={(event) => {
                setLoading(true)
                setSearch(event.target.value)
              }}
            />
          </label>
          <div className="figma-role-tabs" aria-label="Filter by role">
            {['ALL', 'CUSTOMER', 'TECHNICIAN', 'ADMIN'].map((item) => (
              <button
                key={item}
                className={role === item ? 'active' : ''}
                onClick={() => changeFilter(setRole, item)}
              >
                {t(item[0] + item.slice(1).toLowerCase())}
              </button>
            ))}
          </div>
          <label className="figma-status-filter">
            <SlidersIcon />
            <span>{t('Status')}:</span>
            <select
              aria-label="Status filter"
              value={status}
              onChange={(event) => changeFilter(setStatus, event.target.value)}
            >
              <option value="ALL">{t('All')}</option>
              <option value="ACTIVE">{t('Active')}</option>
              <option value="LOCKED">{t('Blocked')}</option>
              <option value="INACTIVE">{t('Inactive')}</option>
            </select>
          </label>
        </div>
        <div className="figma-users-table">
          <table>
            <thead>
              <tr>
                <th>
                  <button
                    type="button"
                    className={`user-column-sort ${sort.by === 'user_number' ? 'active' : ''}`}
                    onClick={() => toggleSort('user_number')}
                    aria-label={t('Sort by sequence number')}
                  >
                    {t('ID')}
                    <span aria-hidden="true">
                      {sort.by === 'user_number' ? (sort.order === 'asc' ? '↑' : '↓') : '↕'}
                    </span>
                  </button>
                </th>
                <th>
                  <button
                    type="button"
                    className={`user-column-sort ${sort.by === 'full_name' ? 'active' : ''}`}
                    onClick={() => toggleSort('full_name')}
                    aria-label={t('Sort by user name')}
                  >
                    {t('USER')}
                    <span aria-hidden="true">
                      {sort.by === 'full_name' ? (sort.order === 'asc' ? 'A–Z' : 'Z–A') : '↕'}
                    </span>
                  </button>
                </th>
                <th>{t('EMAIL')}</th>
                <th>{t('PHONE')}</th>
                <th>{t('ROLE')}</th>
                <th>{t('STATUS')}</th>
                <th>{t('ACTIONS')}</th>
              </tr>
            </thead>
            <tbody>
              <TableState
                loading={loading}
                error={error && !target && !phoneTarget ? error : ''}
                empty={!data.items.length}
                colSpan={7}
                retry={() => {
                  setLoading(true)
                  setRefresh((value) => value + 1)
                }}
              />
              {!loading &&
                !error &&
                data.items.map((row, index) => (
                  <tr key={row.id}>
                    <td>{row.user_number ?? (page - 1) * limit + index + 1}</td>
                    <td>{row.full_name}</td>
                    <td>{row.email}</td>
                    <td className="phone-cell">{row.phone || '—'}</td>
                    <td>
                      <strong className={row.role === 'ADMIN' ? 'admin-role' : ''}>
                        {t(row.role[0] + row.role.slice(1).toLowerCase())}
                      </strong>
                    </td>
                    <td>
                      <span
                        className={`figma-status ${row.status === 'LOCKED' ? 'blocked' : row.status.toLowerCase()}`}
                      >
                        <i />
                        {row.status === 'LOCKED'
                          ? t('Blocked')
                          : t(row.status[0] + row.status.slice(1).toLowerCase())}
                      </span>
                    </td>
                    <td>
                      {row.id === user?.id ? '—' : (
                        <div className="figma-user-action">
                          <button type="button" className="figma-user-action-trigger"
                            aria-label={`${t('Account actions')}: ${row.full_name}`}
                            title={t('Account actions')}
                            aria-haspopup="menu" aria-expanded={openActionId === row.id}
                            onClick={() => setOpenActionId(openActionId === row.id ? null : row.id)}>
                            <MoreIcon />
                          </button>
                          {openActionId === row.id && (
                            <div className={`figma-user-action-menu ${index >= data.items.length - 2 ? 'open-up' : ''}`}
                              role="menu">
                              {row.phone && row.role !== 'ADMIN' && (
                                <button type="button" role="menuitem" onClick={() => {
                                  setOpenActionId(null)
                                  setPhoneTarget(row)
                                  setTargetEmail('')
                                  setTransferReason('')
                                  setOwnershipVerified(false)
                                  setPreviousOwnerNotified(false)
                                  setTransferErrors({})
                                  setError('')
                                }}>
                                  {t('Transfer phone number')}
                                </button>
                              )}
                              <button type="button" role="menuitem" onClick={() => {
                                setOpenActionId(null)
                                setTarget(row)
                              }}>
                                {t(row.status === 'LOCKED' ? 'Unlock account' : 'Lock account')}
                              </button>
                            </div>
                          )}
                        </div>
                      )}
                    </td>
                  </tr>
                ))}
            </tbody>
          </table>
          <Pagination
            page={page}
            total={data.total}
            limit={limit}
            loading={loading}
            pageSizeOptions={[5, 10, 15, 20, 25]}
            onLimit={(value) => {
              setLoading(true)
              setPage(1)
              setLimit(value)
            }}
            onPage={(value) => {
              setLoading(true)
              setPage(value)
            }}
          />
        </div>
      </section>
      {target && (
        <ConfirmDialog
          title={target.status === 'LOCKED' ? 'Unlock user account?' : 'Lock user account?'}
          confirmLabel={target.status === 'LOCKED' ? 'Unlock Account' : 'Lock Account'}
          danger={target.status !== 'LOCKED'}
          busy={busy}
          onCancel={() => {
            setTarget(null)
            setError('')
          }}
          onConfirm={toggleStatus}
        >
          <p>
            {target.status === 'LOCKED' ? 'Restore access for' : 'Prevent'}{' '}
            <strong>{target.full_name}</strong>{' '}
            {target.status === 'LOCKED'
              ? 'to the CoolCare system.'
              : 'from signing in until an administrator unlocks the account.'}
          </p>
          {error && <span className="figma-inline-error">{error}</span>}
        </ConfirmDialog>
      )}
      {phoneTarget && (
        <ConfirmDialog title={t('Transfer phone number')}
          confirmLabel={t('Confirm transfer')} busy={busy}
          cancelLabel={t('Cancel')}
          onCancel={() => { setPhoneTarget(null); setError(''); setTransferErrors({}) }}
          onConfirm={transferPhone}>
          <div className="figma-phone-transfer-form">
            <p>{t('Previous account')}: <strong>{phoneTarget.email}</strong> ({phoneTarget.phone})</p>
            <label>{t('New account email')}
              <input type="email" value={targetEmail} aria-invalid={Boolean(transferErrors.targetEmail)}
                onChange={(event) => {
                  setTargetEmail(event.target.value)
                  setTransferErrors((current) => ({ ...current, targetEmail: '' }))
                }} />
            </label>
            {transferErrors.targetEmail && <span className="figma-inline-error" role="alert">{transferErrors.targetEmail}</span>}
            <label>{t('Verification reason and evidence')}
              <textarea rows={3} value={transferReason} aria-invalid={Boolean(transferErrors.reason)}
                onChange={(event) => {
                  setTransferReason(event.target.value)
                  setTransferErrors((current) => ({ ...current, reason: '' }))
                }} />
            </label>
            <small>{t('An inactive old account alone is not proof. Record how the recipient’s right to use the number was verified.')}</small>
            {transferErrors.reason && <span className="figma-inline-error" role="alert">{transferErrors.reason}</span>}
            <label className="figma-phone-transfer-check">
              <input type="checkbox" checked={ownershipVerified} aria-invalid={Boolean(transferErrors.verifiedOwnership)}
                onChange={(event) => {
                  setOwnershipVerified(event.target.checked)
                  setTransferErrors((current) => ({ ...current, verifiedOwnership: '' }))
                }} />
              {t('I verified the new owner controls this number.')}
            </label>
            {transferErrors.verifiedOwnership && <span className="figma-inline-error" role="alert">{transferErrors.verifiedOwnership}</span>}
            <label className="figma-phone-transfer-check">
              <input type="checkbox" checked={previousOwnerNotified} aria-invalid={Boolean(transferErrors.previousOwnerNotified)}
                onChange={(event) => {
                  setPreviousOwnerNotified(event.target.checked)
                  setTransferErrors((current) => ({ ...current, previousOwnerNotified: '' }))
                }} />
              {t('I notified the previous account owner.')}
            </label>
            {transferErrors.previousOwnerNotified && <span className="figma-inline-error" role="alert">{transferErrors.previousOwnerNotified}</span>}
            <p>{t('Saved address and booking contact numbers stay unchanged. Check any current bookings separately.')}</p>
            {error && <span className="figma-inline-error">{error}</span>}
          </div>
        </ConfirmDialog>
      )}
    </main>
  )
}
