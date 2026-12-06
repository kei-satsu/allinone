import { NextResponse } from 'next/server'
import { supabaseServer } from '@/lib/supabaseServer'

export const dynamic = 'force-dynamic'

const ORDER_PAGE_SIZE = 1000
const MAX_PARALLEL_ORDER_PAGES = 5

export async function POST(request: Request) {
  let body: unknown
  try {
    body = await request.json()
  } catch (error) {
    console.error('Sender counts POST error:', error)
    return NextResponse.json({ error: 'Invalid sender counts request body' }, { status: 400 })
  }

  const senderIdsInput =
    body && typeof body === 'object' && 'senderIds' in body
      ? body.senderIds
      : null
  if (
    !Array.isArray(senderIdsInput) ||
    senderIdsInput.some(
      (id) =>
        !(
          (typeof id === 'string' && id.trim().length > 0) ||
          (typeof id === 'number' && Number.isSafeInteger(id))
        ),
    )
  ) {
    return NextResponse.json(
      { error: 'Sender IDs must be non-empty strings or integers' },
      { status: 400 },
    )
  }

  const senderIds = [
    ...new Set<string>(
      senderIdsInput.map((id: string | number) => String(id).trim()),
    ),
  ]
  if (senderIds.length > 50) {
    return NextResponse.json({ error: 'At most 50 sender IDs are allowed' }, { status: 400 })
  }

  const counts = Object.fromEntries(
    senderIds.map((id) => [id, { unclearedCount: 0, notDeliveredCount: 0 }]),
  )
  if (senderIds.length === 0) return NextResponse.json({ data: counts })

  try {
    const buildOrdersQuery = (includeCount = false) =>
      supabaseServer
        .from('orders')
        .select(
          'sender_id, status, cleared_date',
          includeCount ? { count: 'exact' } : undefined,
        )
        .in('sender_id', senderIds)
        .order('id', { ascending: true })
        .or(
          'and(status.eq.Delivered,cleared_date.is.null),and(status.eq.Settled,cleared_date.is.null),status.is.null,and(status.neq.Delivered,status.neq.Settled,status.neq.Returned)',
        )

    const { data: firstPage, count, error } = await buildOrdersQuery(true).range(
      0,
      ORDER_PAGE_SIZE - 1,
    )
    if (error) return NextResponse.json({ error: error.message }, { status: 500 })

    const orderRows = [...(firstPage || [])]
    const totalPages = Math.ceil((count ?? orderRows.length) / ORDER_PAGE_SIZE)
    for (
      let firstPageNumber = 1;
      firstPageNumber < totalPages;
      firstPageNumber += MAX_PARALLEL_ORDER_PAGES
    ) {
      const pageNumbers = Array.from(
        {
          length: Math.min(
            MAX_PARALLEL_ORDER_PAGES,
            totalPages - firstPageNumber,
          ),
        },
        (_, index) => firstPageNumber + index,
      )
      const pages = await Promise.all(
        pageNumbers.map((pageNumber) =>
          buildOrdersQuery()
            .range(
              pageNumber * ORDER_PAGE_SIZE,
              (pageNumber + 1) * ORDER_PAGE_SIZE - 1,
            ),
        ),
      )
      const failedPage = pages.find((page) => page.error)
      if (failedPage?.error) {
        return NextResponse.json(
          { error: failedPage.error.message },
          { status: 500 },
        )
      }
      orderRows.push(...pages.flatMap((page) => page.data || []))
    }

    for (const order of orderRows) {
      const senderCounts = counts[order.sender_id]
      if (!senderCounts) continue

      if (order.status === 'Delivered' || order.status === 'Settled') {
        senderCounts.unclearedCount += 1
      } else if (order.status !== 'Returned') {
        senderCounts.notDeliveredCount += 1
      }
    }

    return NextResponse.json({ data: counts })
  } catch (error) {
    console.error('Sender counts POST error:', error)
    const message = error instanceof Error ? error.message : 'Internal Server Error'
    return NextResponse.json({ error: message }, { status: 500 })
  }
}
