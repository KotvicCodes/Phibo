import { afterEach, expect, it, vi } from "vitest"
import { fetchOuraCollection, OuraApiError } from "./client"

const range = { start_date: "2026-01-01", end_date: "2026-01-31" }

afterEach(() => {
  vi.unstubAllGlobals()
})

function stubFetch(responses: (() => Response)[]) {
  const fetchMock = vi.fn(async (_input: URL | string, _init?: RequestInit) => {
    const next = responses.shift()

    if (!next) {
      throw new Error("Unexpected request")
    }

    return next()
  })

  vi.stubGlobal("fetch", fetchMock)

  return fetchMock
}

it("follows next_token across pages with the bearer token", async () => {
  const fetchMock = stubFetch([
    () => Response.json({ data: [{ day: "2026-01-01" }], next_token: "page-2" }),
    () => Response.json({ data: [{ day: "2026-01-02" }], next_token: null })
  ])

  const records = await fetchOuraCollection("access", "daily_sleep", range)

  expect(records).toEqual([{ day: "2026-01-01" }, { day: "2026-01-02" }])

  const [firstUrl, firstInit] = fetchMock.mock.calls[0]
  const secondUrl = new URL(String(fetchMock.mock.calls[1][0]))

  expect(String(firstUrl)).toBe(
    "https://api.ouraring.com/v2/usercollection/daily_sleep?start_date=2026-01-01&end_date=2026-01-31"
  )
  expect(firstInit?.headers).toEqual({ Authorization: "Bearer access" })
  expect(secondUrl.searchParams.get("next_token")).toBe("page-2")
  expect(secondUrl.searchParams.get("start_date")).toBe("2026-01-01")
})

it("stops instead of looping when Oura repeats a page token", async () => {
  stubFetch([
    () => Response.json({ data: [], next_token: "same" }),
    () => Response.json({ data: [], next_token: "same" })
  ])

  await expect(
    fetchOuraCollection("access", "daily_sleep", range)
  ).rejects.toBeInstanceOf(OuraApiError)
})

it("retries a short rate limit wait and surfaces a long one", async () => {
  stubFetch([
    () => new Response("{}", { status: 429, headers: { "Retry-After": "0" } }),
    () => Response.json({ data: [{ day: "2026-01-01" }] })
  ])

  await expect(
    fetchOuraCollection("access", "daily_sleep", range)
  ).resolves.toEqual([{ day: "2026-01-01" }])

  stubFetch([
    () => new Response("{}", { status: 429, headers: { "Retry-After": "600" } })
  ])

  await expect(
    fetchOuraCollection("access", "daily_sleep", range)
  ).rejects.toMatchObject({ status: 429 })
})
