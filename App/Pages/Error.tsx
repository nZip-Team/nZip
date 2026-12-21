import { BACK_SCRIPT } from '../Components/BackScript'

/**
 * Error page
 * @param args Arguments
 * @param args.error Error message to display on the page, translated when the language file has it
 * @param args.id Gallery ID for a {id} in the message
 * @param args.t Translation function
 * @returns Object containing the page title, description, and content
 */
// prettier-ignore
export default (args: { error: string; id?: string; t: (key: string) => string; script: (name: string) => string }) => {
  const t = args.t

  return {
    title: `nZip | ${t('Error')}`,
    description: t('Something went wrong.'),
    noindex: true,
    bodyClass: 'page-center',
    content: (
      <>
        <main style={{ marginBottom: '1rem' }}>
          <h1 className="text" style={{ fontSize: '2.75rem' }}>{t('Error')}</h1>
          <p className="text" style={{ fontSize: '1.25rem', fontWeight: 'normal', maxWidth: '90dvw' }} dangerouslySetInnerHTML={{ __html: t(args.error).replace(/\{id\}/g, args.id ?? '') }} />
        </main>
        <a className="text" style={{ fontSize: '1.5rem', marginTop: '0.5rem' }} href="/" data-back>{t('Back')}</a>
        <script dangerouslySetInnerHTML={{ __html: BACK_SCRIPT }} />
      </>
    )
  }
}
