import React, { useCallback, useEffect, useState } from 'react';
import { Platform, Pressable, StyleSheet, Text, View } from 'react-native';
import { Icon } from '../../components/Icon';
import { Body, Button, Card, Field, Label, Screen } from '../../components/ui';
import { api, CheckinReport, downloadFile, errorText, Profile, tz } from '../../lib/api';
import { addDays, dateLong, time, toISODate } from '../../lib/format';
import { notify } from '../../lib/notify';
import { colors, fonts } from '../../theme';

const valid = (x: string) => /^\d{4}-\d{2}-\d{2}$/.test(x);

// Atajos de fechas
function presets() {
  const today = new Date();
  const first = new Date(today.getFullYear(), today.getMonth(), 1);
  const prevFirst = new Date(today.getFullYear(), today.getMonth() - 1, 1);
  const prevLast = addDays(first, -1);
  return [
    { label: 'Hoy', from: toISODate(today), to: toISODate(today) },
    { label: 'Últimos 7 días', from: toISODate(addDays(today, -6)), to: toISODate(today) },
    { label: 'Este mes', from: toISODate(first), to: toISODate(today) },
    { label: 'Mes pasado', from: toISODate(prevFirst), to: toISODate(prevLast) },
  ];
}

// Reporte de entradas (solo administradores): quién vino, qué día y a qué hora, y descarga en Excel
export default function ReportScreen() {
  const p = presets();
  const [from, setFrom] = useState(p[1].from);
  const [to, setTo] = useState(p[1].to);
  const [data, setData] = useState<CheckinReport | null>(null);
  const [busy, setBusy] = useState(false);
  const [downloading, setDownloading] = useState<'xlsx' | 'pdf' | null>(null);
  const [people, setPeople] = useState<Profile[]>([]);
  const [search, setSearch] = useState('');
  const [student, setStudent] = useState<Profile | null>(null); // null = todos

  useEffect(() => {
    api<Profile[]>('/api/admin/users')
      .then((list) => setPeople(list.filter((p) => p.role === 'member')))
      .catch(() => {});
  }, []);

  const q = search.trim().toLowerCase();
  const matches = q
    ? people.filter((p) => p.full_name.toLowerCase().includes(q) || (p.email ?? '').toLowerCase().includes(q)).slice(0, 6)
    : [];

  const query = `tz=${tz()}&from=${from}&to=${to}${student ? `&user=${student.id}` : ''}`;

  const load = useCallback(async () => {
    if (!valid(from) || !valid(to)) return;
    setBusy(true);
    try {
      setData(await api<CheckinReport>(`/api/admin/checkins?${query}`));
    } catch (e) {
      notify('No se pudo cargar', errorText(e));
    }
    setBusy(false);
  }, [from, to, query]);

  useEffect(() => {
    load();
  }, [load]);

  const download = async (format: 'xlsx' | 'pdf') => {
    if (!valid(from) || !valid(to)) return notify('Fecha no válida', 'Usa el formato AAAA-MM-DD, por ejemplo 2026-12-01.');
    setDownloading(format);
    try {
      await downloadFile(`/api/admin/export?${query}${format === 'pdf' ? '&format=pdf' : ''}`, `GYMBROS-entradas-${from}-al-${to}.${format}`);
    } catch (e) {
      notify('No se pudo descargar', errorText(e));
    }
    setDownloading(null);
  };

  return (
    <Screen padBottom={40}>
      <Body style={{ color: colors.muted, fontSize: 13 }}>
        Cada entrada registrada con el QR (o a mano en recepción), con día, hora y persona. Solo los administradores pueden ver y descargar este
        reporte.
      </Body>

      <Card highlight>
        <Label style={{ color: colors.accent }}>PERÍODO</Label>
        <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
          {p.map((x) => {
            const on = x.from === from && x.to === to;
            return (
              <Pressable
                key={x.label}
                onPress={() => {
                  setFrom(x.from);
                  setTo(x.to);
                }}
                accessibilityRole="button"
                accessibilityState={{ selected: on }}
                style={[st.chip, on && { backgroundColor: colors.accent, borderColor: colors.accent }]}
              >
                <Text style={[st.chipText, on && { color: colors.onAccent }]}>{x.label}</Text>
              </Pressable>
            );
          })}
        </View>
        <View style={{ flexDirection: 'row', gap: 10 }}>
          <View style={{ flex: 1 }}>
            <Field label="Desde (AAAA-MM-DD)" value={from} onChangeText={setFrom} autoCapitalize="none" />
          </View>
          <View style={{ flex: 1 }}>
            <Field label="Hasta (AAAA-MM-DD)" value={to} onChangeText={setTo} autoCapitalize="none" />
          </View>
        </View>
        <Label style={{ color: colors.accent, marginTop: 4 }}>ALUMNO</Label>
        {student ? (
          <View style={st.selected}>
            <View style={{ flex: 1 }}>
              <Text style={st.name}>{student.full_name || student.email}</Text>
              <Text style={st.small}>Reporte solo de este alumno</Text>
            </View>
            <Pressable onPress={() => setStudent(null)} accessibilityRole="button" accessibilityLabel="Quitar alumno" style={st.clear}>
              <Icon name="close" size={18} color={colors.text} strokeWidth={2} />
            </Pressable>
          </View>
        ) : (
          <>
            <Field label="Todos, o busca un alumno por nombre o correo" value={search} onChangeText={setSearch} autoCapitalize="none" />
            {matches.length ? (
              <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
                {matches.map((p) => (
                  <Pressable
                    key={p.id}
                    onPress={() => {
                      setStudent(p);
                      setSearch('');
                    }}
                    accessibilityRole="button"
                    style={st.chip}
                  >
                    <Text style={st.chipText}>{p.full_name || p.email}</Text>
                  </Pressable>
                ))}
              </View>
            ) : q ? (
              <Body style={{ color: colors.muted, fontSize: 12 }}>No hay alumnos con ese nombre.</Body>
            ) : null}
          </>
        )}
        <View style={{ flexDirection: 'row', gap: 10 }}>
          <Button title="EXCEL" icon="chart" onPress={() => download('xlsx')} loading={downloading === 'xlsx'} style={{ flex: 1 }} />
          <Button title="PDF" icon="chart" variant="outline" onPress={() => download('pdf')} loading={downloading === 'pdf'} style={{ flex: 1 }} />
        </View>
        {Platform.OS !== 'web' ? (
          <Body style={{ color: colors.muted, fontSize: 12 }}>La descarga funciona en la versión web, desde el computador o el navegador.</Body>
        ) : null}
        <Body style={{ color: colors.muted, fontSize: 12 }}>
          Excel: 4 hojas (Resumen con indicadores, 3 gráficos y top 10; todas las entradas; por persona; por día). PDF: la página 1 es el tablero con
          gráficos y las siguientes el cuadro de persona, día y hora, listo para imprimir o enviar.
        </Body>
      </Card>

      {data ? (
        <View style={{ flexDirection: 'row', gap: 10 }}>
          <View style={st.tile}>
            <Text style={st.tileNum}>{data.total}</Text>
            <Text style={st.small}>Entradas</Text>
          </View>
          <View style={st.tile}>
            <Text style={st.tileNum}>{data.unique_people}</Text>
            <Text style={st.small}>Personas distintas</Text>
          </View>
        </View>
      ) : null}

      <Label>{busy ? 'CARGANDO…' : data?.who ? `ENTRADAS DE ${data.who.toUpperCase()}` : 'ENTRADAS DEL PERÍODO'}</Label>
      <Card style={{ padding: 0, gap: 0, overflow: 'hidden' }}>
        {data && data.rows.length === 0 ? (
          <View style={st.row}>
            <Text style={st.name}>No hay entradas en estas fechas</Text>
          </View>
        ) : null}
        {data?.rows.map((r, i) => (
          <View key={r.created_at + r.email} style={[st.row, i > 0 && { borderTopWidth: 1, borderTopColor: colors.border }]}>
            <View style={st.when}>
              <Text style={st.time}>{time(r.created_at)}</Text>
              <Text style={st.small}>{dateLong(new Date(r.created_at)).replace(/ \d{4}$/, '')}</Text>
            </View>
            <View style={{ flex: 1, gap: 2 }}>
              <Text style={st.name}>{r.full_name || r.email}</Text>
              <Text style={st.small} numberOfLines={1}>
                {r.method === 'manual' ? 'Manual' : 'QR'}
                {r.scanned_by_name ? ` · registró ${r.scanned_by_name}` : ''}
              </Text>
            </View>
          </View>
        ))}
      </Card>
      {data && data.total > data.rows.length ? (
        <Body style={{ color: colors.muted, fontSize: 12, textAlign: 'center' }}>
          Se muestran las últimas {data.rows.length} de {data.total}. El Excel trae todas.
        </Body>
      ) : null}
    </Screen>
  );
}

const st = StyleSheet.create({
  chip: { minHeight: 36, paddingHorizontal: 12, borderRadius: 18, borderWidth: 1, borderColor: colors.border, justifyContent: 'center' },
  chipText: { fontFamily: fonts.semibold, fontSize: 12, color: colors.text },
  tile: { flex: 1, backgroundColor: colors.card, borderWidth: 1, borderColor: colors.border, borderRadius: 16, padding: 14, gap: 2 },
  tileNum: { fontFamily: fonts.number, fontSize: 30, color: colors.accent },
  small: { fontFamily: fonts.regular, fontSize: 12, color: colors.muted },
  row: { minHeight: 58, paddingHorizontal: 16, paddingVertical: 10, flexDirection: 'row', alignItems: 'center', gap: 14 },
  when: { width: 64 },
  time: { fontFamily: fonts.number, fontSize: 22, color: colors.text },
  name: { fontFamily: fonts.semibold, fontSize: 15, color: colors.text },
  selected: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    padding: 12,
    borderRadius: 14,
    borderWidth: 1.5,
    borderColor: colors.accent,
    backgroundColor: colors.accentFaint,
  },
  clear: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center' },
});
