import { Button } from "@charcuterie/ui"
import { Check, Eraser, Moon } from "lucide-react"
import { useState } from "react"
import {
  BEDTIME_HOUR_OPTIONS,
  BEDTIME_MERIDIEM_OPTIONS,
  type BedtimeParts,
  bedtimeLabel,
  bedtimeMinuteOptions,
  bedtimeParts,
  DEFAULT_BEDTIME_PARTS,
  storedBedtime,
} from "../lib/bedtime"
import type { Person } from "../lib/types"
import { setPersonBedtime } from "../state/people"
import { setStatus } from "../state/store"
import { SelectListbox } from "./SelectListbox"

/**
 * Set, change, or clear one person's bedtime.
 *
 * decision 2026-12-09-a-bedtime-belongs-to-a-person-and-is-a-wall-clock-time. A bedtime belongs to
 * a person, and only some people have one. The TV guide shows it when that person is being
 * watched for; it never blocks, delays, or locks playback, and the panel says so.
 *
 * Chosen, THEN saved, like the photo panel: the pickers change nothing until Save, so a person
 * can try a time without every TV seeing each step.
 */
export function PersonBedtimePanel({
  onClose,
  person,
}: {
  person: Person
  onClose: () => void
}) {
  const stored = person.bedtime ?? null
  const [parts, setParts] = useState<BedtimeParts>(
    () => bedtimeParts(stored) ?? DEFAULT_BEDTIME_PARTS,
  )
  const [isSaving, setIsSaving] = useState(false)
  const picked = storedBedtime(parts)
  const isChanged = picked !== stored
  const pick =
    (key: keyof BedtimeParts) => (value: string) =>
      setParts((current) => ({ ...current, [key]: value }))

  const write = async (next: string | null) => {
    setIsSaving(true)
    try {
      await setPersonBedtime(person.id, next)
      setStatus(
        next
          ? `Bedtime for ${person.displayName} is ${bedtimeLabel(next)}`
          : `${person.displayName} has no bedtime`,
        "ok",
      )
      onClose()
    } catch (error) {
      setStatus(
        `Could not save the bedtime: ${(error as Error).message}`,
        "err",
      )
      setIsSaving(false)
    }
  }

  return (
    <span
      className="bedtimepanel"
      data-testid={`bedtimepanel-${person.id}`}
    >
      <span className="bedtimepickers">
        <SelectListbox
          id={`bedtime-hour-${person.id}`}
          isDisabled={isSaving}
          label={`Bedtime hour for ${person.displayName}`}
          onChange={pick("hour")}
          options={BEDTIME_HOUR_OPTIONS}
          size="sm"
          value={parts.hour}
        />
        <span aria-hidden="true">:</span>
        <SelectListbox
          id={`bedtime-minute-${person.id}`}
          isDisabled={isSaving}
          label={`Bedtime minute for ${person.displayName}`}
          onChange={pick("minute")}
          options={bedtimeMinuteOptions(parts.minute)}
          size="sm"
          value={parts.minute}
        />
        <SelectListbox
          id={`bedtime-meridiem-${person.id}`}
          isDisabled={isSaving}
          label={`AM or PM for ${person.displayName}'s bedtime`}
          onChange={pick("meridiem")}
          options={BEDTIME_MERIDIEM_OPTIONS}
          size="sm"
          value={parts.meridiem}
        />
      </span>
      <span className="bedtimebuttons">
        <Button
          intent="accent"
          isDisabled={isSaving || !isChanged}
          onClick={() => void write(picked)}
          size="sm"
        >
          <Moon aria-hidden="true" size={14} />
          Save bedtime
        </Button>
        {stored ? (
          <Button
            appearance="outline"
            intent="danger"
            isDisabled={isSaving}
            onClick={() => void write(null)}
            size="sm"
          >
            <Eraser aria-hidden="true" size={14} />
            No bedtime
          </Button>
        ) : null}
        <Button
          appearance="outline"
          intent="neutral"
          isDisabled={isSaving}
          onClick={onClose}
          size="sm"
        >
          <Check aria-hidden="true" size={14} />
          Done
        </Button>
      </span>
      <span className="bedtimehint">
        The TV guide shows this bedtime when{" "}
        {person.displayName} is watching. It never stops or
        delays playback.
      </span>
    </span>
  )
}
