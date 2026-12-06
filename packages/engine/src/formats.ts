const EXT_FORMAT: Record<string, string> = {
  docx: 'docx', pdf: 'pdf',
}

export function formatOf(filename: string): string {
  const ext = filename.includes('.') ? filename.split('.').pop()!.toLowerCase() : ''
  return EXT_FORMAT[ext] ?? ext
}

export const SUPPORTED_IMPORT = ['docx', 'pdf']
