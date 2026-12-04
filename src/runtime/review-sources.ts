import { z } from 'zod';
import { isDeepStrictEqual } from 'node:util';
import { AppError, type Job, type ReviewSnapshot, type Task } from '../core/types.js';

export const sourceReviewQuery = z
  .object({
    publication: z.number().int().positive(),
    commentId: z.string().min(1).optional(),
    offset: z.number().int().nonnegative().default(0),
    list: z.boolean().optional(),
  })
  .strict();

export const sourceReviewTool = {
  type: 'function',
  name: 'read_source_review',
  description:
    'Read original Markdown from a published source. Omit commentId for the summary, or use list=true to page through comment IDs and positions. Follow nextOffset until it is null.',
  inputSchema: z.toJSONSchema(sourceReviewQuery, { target: 'draft-7' }),
};

export function sourcePublications(task: Task, job: Job) {
  if (job.kind === 'fix' && job.role === 'author')
    return task.feedback?.status === 'published' ? [task.feedback] : [];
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

export function sourceReviewIndex(publications: ReviewSnapshot[], includeComments = true) {
  return publications.map((snapshot, index) => ({
    publication: index + 1,
    url: snapshot.url,
    summaryLength: snapshot.body.length,
    commentCount: snapshot.comments.length,
    ...(includeComments && {
      comments: snapshot.comments.map(({ id, location }) => ({ id, location })),
    }),
  }));
}

export function readSourceReview(publications: ReviewSnapshot[], input: unknown) {
  const { publication, commentId, offset, list } = sourceReviewQuery.parse(input);
  const review = publications[publication - 1];
  if (list && review && offset <= review.comments.length) {
    const end = Math.min(offset + 16, review.comments.length);
    return {
      publication,
      comments: review.comments.slice(offset, end).map(({ id, location }) => ({ id, location })),
      nextOffset: end < review.comments.length ? end : null,
    };
  }
  const comment = review?.comments.find((item) => item.id === commentId);
  const body = list ? undefined : commentId === undefined ? review?.body : comment?.body;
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
    location: comment?.location,
    markdown: body.slice(offset, end),
    nextOffset: end < body.length ? end : null,
  };
}
