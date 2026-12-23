import {
  calculateAverageEmotionIntensity,
  getMostSpecificEmotionId,
  getRecordEmotionIntensities,
  getRecordEmotionSelections,
  normalizeEmotionIntensities,
  normalizeEmotionSelections,
  type ThoughtRecord,
} from '../types';
import { monthKeyOf, yearOfMonthKey } from './monthKey';

export type ThoughtRecordInput = Omit<ThoughtRecord, 'id' | 'updatedAt'>;

export interface EmotionRow {
  position: number;
  core: string | null;
  secondary: string | null;
  tertiary: string | null;
  emotionId: string;
  intensity: number;
}

export interface RecordRow {
  id: string;
  occurredAt: number;
  monthKey: string;
  year: number;
  situation: string;
  thoughts: string;
  avgIntensity: number;
  payload: string;
  updatedAt: number;
  emotions: EmotionRow[];
}

export function prepareRecord(input: ThoughtRecordInput, opts: { id?: string } = {}): ThoughtRecord {
  const dateTime = input.dateTime instanceof Date ? new Date(input.dateTime.getTime()) : new Date(input.dateTime);
  const emotionSelections = normalizeEmotionSelections(input.emotionSelections);
  const emotionIntensities = normalizeEmotionIntensities(input.emotionIntensities);
  const emotionIntensity = calculateAverageEmotionIntensity(
    input.emotionIntensities,
    input.emotionIntensity
  );

  return {
    id: opts.id ?? crypto.randomUUID(),
    dateTime,
    situation: input.situation,
    automaticThoughts: input.automaticThoughts,
    emotionIntensity,
    emotionIntensities,
    emotionSelections,
    ...(input.coreEmotion !== undefined ? { coreEmotion: input.coreEmotion } : {}),
    ...(input.secondaryEmotion !== undefined ? { secondaryEmotion: input.secondaryEmotion } : {}),
    ...(input.tertiaryEmotion !== undefined ? { tertiaryEmotion: input.tertiaryEmotion } : {}),
  };
}

export function toRecordRow(record: ThoughtRecord, updatedAt: number, monthKey?: string): RecordRow {
  const dateTime = record.dateTime instanceof Date ? record.dateTime : new Date(record.dateTime);
  const occurredAt = dateTime.getTime();
  if (Number.isNaN(occurredAt)) {
    throw new RangeError('Invalid record dateTime');
  }

  const resolvedMonthKey = monthKey ?? monthKeyOf(dateTime);
  const year = yearOfMonthKey(resolvedMonthKey);
  const thoughts = record.automaticThoughts ?? '';
  const avgIntensity = calculateAverageEmotionIntensity(
    record.emotionIntensities,
    record.emotionIntensity
  );

  const normalizedSelections = normalizeEmotionSelections(record.emotionSelections);
  const normalizedIntensities = normalizeEmotionIntensities(record.emotionIntensities);

  const selections = getRecordEmotionSelections(record);
  const alignedIntensities = getRecordEmotionIntensities(record);
  const intensityById = new Map(alignedIntensities.map((e) => [e.emotionId, e.intensity] as const));

  const emotions: EmotionRow[] = [];
  for (const selection of selections) {
    const emotionId = getMostSpecificEmotionId(selection);
    if (!emotionId) continue;
    emotions.push({
      position: emotions.length,
      core: selection.coreEmotion ?? null,
      secondary: selection.secondaryEmotion ?? null,
      tertiary: selection.tertiaryEmotion ?? null,
      emotionId,
      intensity: intensityById.get(emotionId) ?? avgIntensity,
    });
  }

  const canonicalPayload: Record<string, unknown> = {
    id: record.id,
    dateTime: dateTime.toISOString(),
    situation: record.situation,
    automaticThoughts: thoughts,
    emotionIntensity: avgIntensity,
    ...(record.emotionIntensities !== undefined ? { emotionIntensities: normalizedIntensities } : {}),
    ...(record.emotionSelections !== undefined ? { emotionSelections: normalizedSelections } : {}),
    ...(record.coreEmotion !== undefined ? { coreEmotion: record.coreEmotion } : {}),
    ...(record.secondaryEmotion !== undefined ? { secondaryEmotion: record.secondaryEmotion } : {}),
    ...(record.tertiaryEmotion !== undefined ? { tertiaryEmotion: record.tertiaryEmotion } : {}),
  };

  return {
    id: record.id,
    occurredAt,
    monthKey: resolvedMonthKey,
    year,
    situation: record.situation,
    thoughts,
    avgIntensity,
    payload: JSON.stringify(canonicalPayload),
    updatedAt,
    emotions,
  };
}

export function fromPayload(payload: string, updatedAt: number): ThoughtRecord {
  const raw = JSON.parse(payload) as Omit<ThoughtRecord, 'dateTime' | 'updatedAt'> & {
    dateTime: string | number | Date;
  };
  return {
    ...raw,
    dateTime: new Date(raw.dateTime),
    ...(updatedAt > 0 ? { updatedAt: new Date(updatedAt).toISOString() } : {}),
  };
}
