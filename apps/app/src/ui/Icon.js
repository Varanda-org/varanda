// The app's icons: Feather glyphs from @expo/vector-icons under Portuguese
// names. Drawn shapes cover filled marks and glyphs that font lacks, so the
// app loads one icon font. The mock draws the active tab with a thicker
// stroke (2.3); a font glyph has one fixed weight, so the colour carries the
// active state instead.

import Feather from '@expo/vector-icons/Feather'
import Svg, { Path, Polygon } from 'react-native-svg'
import { View } from 'react-native'
import { useTheme } from './ThemeProvider'

const GLYPHS = {
  casa: 'home',
  gente: 'users',
  pessoa: 'user',
  resposta: 'message-circle',
  conversas: 'message-square',
  lapis: 'edit-2',
  engrenagem: 'settings',
  sinc: 'refresh-cw',
  rede: 'wifi',
  semconexao: 'wifi-off',
  voltar: 'chevron-left',
  seta: 'chevron-right',
  fechar: 'x',
  bandeira: 'flag',
  bloquear: 'slash',
  seta_cima: 'arrow-up',
  copiar: 'copy',
  salvar: 'bookmark',
  chave: 'key',
  ok: 'check',
  atualizar: 'rotate-cw',
  olho: 'eye',
  olho_fechado: 'eye-off',
  seguir: 'user-plus',
  sino: 'bell',
  coracao: 'heart',
  republicar: 'repeat',
  citar: 'edit-3',
  lixeira: 'trash-2',
  recado: 'mail',
  lupa: 'search',
  mais: 'more-horizontal',
  compartilhar: 'share',
  link: 'link',
  microfone: 'mic',
  musica: 'music',
  anterior: 'skip-back',
  proxima: 'skip-forward',
  som: 'volume-2',
  mudo: 'volume-x',
  externo: 'external-link',
  camera: 'camera',
  imagem: 'image',
  encaminhar: 'corner-up-right',
  responder: 'corner-up-left',
  tocar: 'play',
  pausar: 'pause',
  parar: 'square',
  expandir: 'maximize-2',
  sorriso: 'smile',
  clipe: 'paperclip',
  mensagem: 'mail',
  esquerda: 'arrow-left',
  direita: 'arrow-right',
  baixo: 'arrow-down',
  escolher: 'chevron-down',
  info: 'info',
  codigo: 'code',
  filtro: 'filter',
  grade: 'grid',
  lista: 'list',
  enquete: 'bar-chart-2',
  evento: 'calendar',
  relogio: 'clock',
  mapa: 'map',
  estrela: 'star',
  cat_casa: 'home',
  cat_eletronicos: 'smartphone',
  cat_infantil: 'smile',
  cat_esporte: 'activity',
  cat_veiculos: 'truck',
  cat_comida: 'coffee',
  cat_aulas: 'book-open',
  cat_beleza: 'scissors',
  cat_reparos: 'tool',
  cat_outros: 'package',
  sair: 'log-out'
}

// Feather icon geometry, MIT licensed (Copyright (c) 2013-2017 Cole Bemis),
// the same set the app already ships as a font.
const FEATHER_HEART = 'M20.84 4.61a5.5 5.5 0 0 0-7.78 0L12 5.67l-1.06-1.06a5.5 5.5 0 0 0-7.78 7.78l1.06 1.06L12 21.23l7.78-7.78 1.06-1.06a5.5 5.5 0 0 0 0-7.78z'
const FEATHER_STAR = '12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2'

function filledHeart ({ size, tint, style }) {
  return (
    <Svg width={size} height={size} viewBox='0 0 24 24' style={style}>
      <Path d={FEATHER_HEART} fill={tint} stroke={tint} strokeWidth={2} strokeLinejoin='round' />
    </Svg>
  )
}

function filledStar ({ size, tint, style }) {
  return (
    <Svg width={size} height={size} viewBox='0 0 24 24' style={style}>
      <Polygon points={FEATHER_STAR} fill={tint} stroke={tint} strokeWidth={2} strokeLinejoin='round' />
    </Svg>
  )
}

// Feather's archive reads as a storage box, and Feather has no shirt.
// Outlines on its grid sit beside the font glyphs at the same stroke weight.
function shirt ({ size, tint, style }) {
  return (
    <Svg width={size} height={size} viewBox='0 0 24 24' style={style}>
      <Path
        d='M9.5 2.5 C10.5 7 13.5 7 14.5 2.5 L14.5 4.5 L16 5.5 L22 8 L19.5 12.5 L16 11 V22 H8 V11 L4.5 12.5 L2 8 L8 5.5 L9.5 4.5 Z'
        fill='none'
        stroke={tint}
        strokeWidth={2}
        strokeLinecap='round'
        strokeLinejoin='round'
      />
    </Svg>
  )
}

function bed ({ size, tint, style }) {
  return (
    <Svg width={size} height={size} viewBox='0 0 24 24' style={style}>
      <Path
        d='M3 5 V19 M3 16 H21 V19 M3 11 H18 A3 3 0 0 1 21 14 V16'
        fill='none'
        stroke={tint}
        strokeWidth={2}
        strokeLinecap='round'
        strokeLinejoin='round'
      />
      <Path
        d='M6 11 V10 A2 2 0 0 1 8 8 H10 A2 2 0 0 1 12 10 V11'
        fill='none'
        stroke={tint}
        strokeWidth={2}
        strokeLinecap='round'
        strokeLinejoin='round'
      />
    </Svg>
  )
}

const SVG_GLYPHS = {
  cat_roupa: shirt,
  cat_moveis: bed
}

// lineHeight = size: the glyph's box is exactly `size` tall (on the web the
// default line height adds about 10 %, which pushed the tab labels out).
export function Icon ({ name, size = 24, color, style, filled }) {
  const { colors } = useTheme()
  const tint = color === undefined ? colors.ink : color
  // Feather has no chair: drawn on its 24-unit grid with the same 2-unit stroke.
  if (name === 'cadeira') {
    const unit = size / 24
    const stroke = { position: 'absolute', borderColor: tint, borderWidth: 2 * unit, borderRadius: 2 * unit }
    const leg = { position: 'absolute', top: 15 * unit, width: 2 * unit, height: 6 * unit, borderRadius: unit, backgroundColor: tint }
    return (
      <View style={[{ width: size, height: size }, style]}>
        <View style={{ ...stroke, left: 7 * unit, top: 3 * unit, width: 10 * unit, height: 10 * unit }} />
        <View style={{ ...stroke, left: 4 * unit, top: 11 * unit, width: 16 * unit, height: 6 * unit }} />
        <View style={{ ...leg, left: 5 * unit }} />
        <View style={{ ...leg, left: 17 * unit }} />
      </View>
    )
  }
  // Feather has no street, so it is drawn on its 24-unit grid with the same
  // stroke; the scene is the street seen from the veranda (road to the horizon,
  // dashed centre line). End points (3,20)-(10,6) and (21,20)-(14,6).
  if (name === 'rua') {
    const unit = size / 24
    const bar = { position: 'absolute', backgroundColor: tint, borderRadius: unit }
    const edge = { ...bar, top: (13 - 15.65 / 2) * unit, width: 2 * unit, height: 15.65 * unit }
    const dash = { ...bar, left: 11 * unit, width: 2 * unit }
    return (
      <View style={[{ width: size, height: size }, style]}>
        <View style={{ ...bar, left: 8 * unit, top: 4 * unit, width: 8 * unit, height: 2 * unit }} />
        <View style={{ ...edge, left: (6.5 - 1) * unit, transform: [{ rotate: '26.57deg' }] }} />
        <View style={{ ...edge, left: (17.5 - 1) * unit, transform: [{ rotate: '-26.57deg' }] }} />
        <View style={{ ...dash, top: 15 * unit, height: 4 * unit }} />
        <View style={{ ...dash, top: 10.5 * unit, height: 3 * unit }} />
        <View style={{ ...dash, top: 7.5 * unit, height: 2 * unit }} />
      </View>
    )
  }
  // Feather has no market stall: a barraca de feira (striped canopy, scalloped
  // valance, poles, counter) on its 24-unit grid with the same 2-unit stroke.
  if (name === 'feira') {
    const unit = size / 24
    const fill = { position: 'absolute', backgroundColor: tint }
    const ring = { position: 'absolute', top: -4 * unit, width: 8 * unit, height: 8 * unit, borderRadius: 4 * unit, borderWidth: 2 * unit, borderColor: tint }
    return (
      <View style={[{ width: size, height: size }, style]}>
        <View style={{ position: 'absolute', left: 2 * unit, top: 3 * unit, width: 20 * unit, height: 6 * unit, borderWidth: 2 * unit, borderRadius: 2 * unit, borderColor: tint }} />
        <View style={{ ...fill, left: 8 * unit, top: 3 * unit, width: 2 * unit, height: 6 * unit }} />
        <View style={{ ...fill, left: 14 * unit, top: 3 * unit, width: 2 * unit, height: 6 * unit }} />
        <View style={{ position: 'absolute', left: 2 * unit, top: 8 * unit, width: 20 * unit, height: 4 * unit, overflow: 'hidden' }}>
          <View style={{ ...ring, left: 0 }} />
          <View style={{ ...ring, left: 6 * unit }} />
          <View style={{ ...ring, left: 12 * unit }} />
        </View>
        <View style={{ ...fill, borderRadius: unit, left: 2 * unit, top: 8 * unit, width: 2 * unit, height: 13 * unit }} />
        <View style={{ ...fill, borderRadius: unit, left: 20 * unit, top: 8 * unit, width: 2 * unit, height: 13 * unit }} />
        <View style={{ ...fill, borderRadius: unit, left: 2 * unit, top: 16 * unit, width: 20 * unit, height: 2 * unit }} />
      </View>
    )
  }
  // Feather has outline glyphs only: a liked heart fills that same outline.
  if (name === 'coracao' && filled) {
    return filledHeart({ size, tint, style })
  }
  // Same for a chosen rating star: solid against Feather's outline, so the
  // choice shows by shape and not only by colour.
  if (name === 'estrela' && filled) {
    return filledStar({ size, tint, style })
  }
  if (SVG_GLYPHS[name]) {
    return SVG_GLYPHS[name]({ size, tint, style })
  }
  return <Feather name={GLYPHS[name] || name} size={size} color={tint} style={[{ lineHeight: size }, style]} />
}

// Loads the icon font; resolves even when loading fails (glyphs then show
// as blanks rather than crashing the app).
export async function loadIcons () {
  try { await Feather.loadFont() } catch {}
}
