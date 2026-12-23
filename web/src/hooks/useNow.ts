import { useEffect, useState } from "react"

/** This device's clock, read again every second while `isTicking`. */
export function useNow(isTicking: boolean): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!isTicking) return
    const timer = window.setInterval(
      () => setNow(Date.now()),
      1_000,
    )
    return () => window.clearInterval(timer)
  }, [isTicking])
  return now
}
