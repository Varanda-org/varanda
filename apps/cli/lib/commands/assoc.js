'use strict'

const { refuseExisting, writeNew } = require('../write-new')
const { initAssociation, showAssociation, issueCertificate, issueSeederCertificate, issueIssuerCertificate, issueModeratorCertificate, revokeSeeder } = require('@varanda/core/lib/assoc')

function usage (message) {
  const err = new Error(message)
  err.code = 'USAGE'
  return err
}

function print (flags, result, line) {
  process.stdout.write((flags.json ? JSON.stringify(result) : line) + '\n')
}

function writePretty (file, value) {
  writeNew(file, JSON.stringify(value, null, 2) + '\n')
}

async function run (flags) {
  const sub = flags.positionals[0]
  const dir = flags.dataDir
  if (flags.out && sub && sub.startsWith('certify')) refuseExisting(flags.out)
  if (sub === 'init') {
    const { publicKey } = initAssociation(dir)
    print(flags, { publicKey }, 'chave pública da associação: ' + publicKey)
  } else if (sub === 'show') {
    const { publicKey } = showAssociation(dir)
    print(flags, { publicKey }, 'chave pública da associação: ' + publicKey)
  } else if (sub === 'certify') {
    if (!flags.member) throw usage('informe --member <hex>')
    const cert = issueCertificate(dir, {
      member: flags.member,
      ageBand: flags.ageBand || '18+',
      method: flags.method || 'stub'
    })
    if (flags.out) {
      writePretty(flags.out, cert)
      print(flags, { out: flags.out, cert }, 'certificado gravado em ' + flags.out)
    } else {
      process.stdout.write(JSON.stringify(cert) + '\n')
    }
  } else if (sub === 'certify-seeder') {
    if (!flags.seeder) throw usage('informe --seeder <hex>')
    const cert = issueSeederCertificate(dir, { seeder: flags.seeder, validDays: flags.validDays })
    if (flags.out) {
      writePretty(flags.out, cert)
      print(flags, { out: flags.out, cert }, 'certificado do semeador gravado em ' + flags.out)
    } else {
      process.stdout.write(JSON.stringify(cert) + '\n')
    }
  } else if (sub === 'certify-issuer') {
    if (!flags.issuer) throw usage('informe --issuer <hex>')
    const cert = issueIssuerCertificate(dir, { issuer: flags.issuer })
    if (flags.out) {
      writePretty(flags.out, cert)
      print(flags, { out: flags.out, cert }, 'certificado do emissor gravado em ' + flags.out)
    } else {
      process.stdout.write(JSON.stringify(cert) + '\n')
    }
  } else if (sub === 'certify-moderator') {
    if (!flags.moderator) throw usage('informe --moderator <hex>')
    const cert = issueModeratorCertificate(dir, { moderator: flags.moderator })
    if (flags.out) {
      writePretty(flags.out, cert)
      print(flags, { out: flags.out, cert }, 'certificado da moderação gravado em ' + flags.out)
    } else {
      process.stdout.write(JSON.stringify(cert) + '\n')
    }
  } else if (sub === 'revoke-seeder') {
    if (!flags.seeder) throw usage('informe --seeder <hex>')
    const undo = flags.undo === true
    const { list, changed, file } = await revokeSeeder(dir, { seeder: flags.seeder, undo })
    if (flags.json) {
      process.stdout.write(JSON.stringify({ op: undo ? 'unrevoke' : 'revoke', seeder: flags.seeder, changed, list, file }) + '\n')
      return
    }
    const said = undo
      ? (changed ? 'revogação desfeita: ' : 'semeador não estava revogado: ')
      : (changed ? 'semeador revogado: ' : 'semeador já estava revogado: ')
    process.stdout.write(said + flags.seeder + '\n')
    // Also when unchanged: a run that died after writing the list (or a
    // failed publish) is retried by running the same command again.
    if (list) {
      process.stdout.write('lista de semeadores revogados seq ' + list.seq + ' gravada em ' + file + '\n')
      process.stdout.write('publique com: mod publish --file ' + file + '\n')
    }
  } else {
    throw usage('node bin/varanda.js assoc init|show|certify|certify-seeder|certify-issuer|certify-moderator|revoke-seeder')
  }
}

module.exports = {
  commands: {
    assoc: { summary: 'chave da associação de teste e certificados de membro', run }
  }
}
