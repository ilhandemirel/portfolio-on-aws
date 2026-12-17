/**
 * CloudFront Function (viewer request, default behavior): maps the single-page
 * app's routes to files in the bucket.
 *
 *   /admin, /privacy         -> /index.html
 *   /projects/<slug>         -> /projects/<slug>/index.html  (prerendered per project)
 *   anything unknown         -> untouched
 *
 * An untouched unknown path does not exist in S3. S3 answers 403 and the
 * distribution's custom error response turns that into /404.html with a real 404,
 * instead of the usual SPA habit of answering 200 to every made-up address.
 *
 * Runtime: cloudfront-js-2.0, kept to ES5 syntax.
 */
var APP_ROUTES = { '/admin': true, '/privacy': true }

function handler(event) {
  var request = event.request
  var uri = request.uri
  if (uri === '/') return request

  // Private objects. Compare the DECODED path: S3 looks keys up decoded, so a check
  // on the raw text is bypassed by writing "/%70rivate/". The bucket policy denies
  // the same prefix; this is the second lock.
  var plain
  try {
    plain = decodeURIComponent(uri).toLowerCase()
  } catch (e) {
    return { statusCode: 400, statusDescription: 'Bad Request' }
  }
  if (plain.indexOf('/private') === 0 || plain.indexOf('//') !== -1) {
    return { statusCode: 404, statusDescription: 'Not Found' }
  }

  // A dot in the last segment means a real file.
  if (uri.substring(uri.lastIndexOf('/') + 1).indexOf('.') !== -1) return request

  var clean = uri.replace(/\/+$/, '')
  if (APP_ROUTES[clean]) request.uri = '/index.html'
  else if (/^\/(projects|posts)\/[^/]+$/.test(clean)) request.uri = clean + '/index.html'
  return request
}
