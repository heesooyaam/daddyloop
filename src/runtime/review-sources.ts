import { z } from 'zod';
import { isDeepStrictEqual } from 'node:util';
import { AppError, type ReviewSnapshot, type Task } from '../core/types.js';

export const sourceReviewQuery = z
  .object({
    publication: z.number().int().positive(),
    commentId: z.string().min(1).optional(),
    offset: z.number().int().nonnegative().default(0),
  })
  .strict();

export const sourceReviewTool = {
  type: 'function',
  name: 'read_source_review',
  description:
    'Read original Markdown from a published source of this review. Omit commentId for the summary. Follow nextOffset until it is null.',
  inputSchema: z.toJSONSchema(sourceReviewQuery, { target: 'draft-7' }),
};

export function sourcePublications(task: Task) {
  const publications = [...(task.earlierPublishedFeedback ?? []), task.feedback].filter(
    (snapshot): snapshot is ReviewSnapshot => snapshot?.status === 'published',
  );
  if (
    task.snapshot?.status === 'published' &&
    !publications.some((publication) => isDeepStrictEqual(publication, task.snapshot))
  )
    publications.push(task.snapshot);
  return publications;
}

export function sourceReviewIndex(publications: ReviewSnapshot[]) {
  return publications.map((snapshot, index) => ({
    publication: index + 1,
    url: snapshot.url,
    summaryLength: snapshot.body.length,
    comments: snapshot.comments.map(({ id, location }) => ({ id, location })),
  }));
}

export function readSourceReview(publications: ReviewSnapshot[], input: unknown) {
  const { publication, commentId, offset } = sourceReviewQuery.parse(input);
  const review = publications[publication - 1];
  const body =
    commentId === undefined
      ? review?.body
      : review?.comments.find((comment) => comment.id === commentId)?.body;
  if (body === undefined || offset > body.length)
    throw new AppError(
      'review_source_missing',
      'Choose a publication, comment and offset from this review.',
    );
  let end = Math.min(offset + 16000, body.length);
  // Keep a supplementary Unicode character within one page.
  if (end < body.length && /[\uDC00-\uDFFF]/u.test(body[end])) end--;
  return {
    publication,
    commentId,
    markdown: body.slice(offset, end),
    nextOffset: end < body.length ? end : null,
  };
}
