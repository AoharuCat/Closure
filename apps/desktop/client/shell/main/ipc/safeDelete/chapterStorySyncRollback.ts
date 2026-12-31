export function rollbackChapterStorySyncMutationsInDoc(
  doc: Record<string, any>,
  originalDoc: Record<string, any>,
  chapterId: string,
  episodeIds: ReadonlySet<string>,
  keepEpisodeOutline: boolean,
  removedRefs: string[],
  updatedRefs: string[],
): void {
  const matchSource = (ref: unknown): boolean => {
    if (typeof ref !== 'string' || !ref) return false;
    return (
      ref === chapterId ||
      episodeIds.has(ref) ||
      ref === `chapters/${chapterId}.md` ||
      ref.startsWith(`${chapterId}:`)
    );
  };

  const readLegacyField = (item: any, ...keys: string[]): unknown => {
    for (const k of keys) {
      if (item && item[k] !== undefined) return item[k];
    }
    if (Array.isArray(item?.legacyFields)) {
      for (const lf of item.legacyFields) {
        if (lf && typeof lf.path === 'string') {
          const stripped = lf.path.replace(/^\/+/, '');
          if (keys.includes(stripped)) return lf.value;
        }
      }
    }
    return undefined;
  };

  if (Array.isArray(doc.asset_cards)) {
    const beforeLen = doc.asset_cards.length;
    doc.asset_cards = doc.asset_cards.filter((card: any) => {
      const createdBy = readLegacyField(
        card,
        'created_by_chapter',
        'createdByChapter',
        'sourceChapterId',
        'createdInEpisodeId',
      );
      const cardSource = readLegacyField(card, 'source');
      const onlyFromRolledBackChapter =
        Array.isArray(card?.sourceRefs) &&
        card.sourceRefs.length > 0 &&
        card.sourceRefs.every((r: unknown) => matchSource(r));
      const isSyncDraft =
        card?.status === 'draft' || cardSource === 'story-sync' || cardSource === 'ai';
      if (isSyncDraft && (matchSource(createdBy) || onlyFromRolledBackChapter)) {
        removedRefs.push(`asset_cards.${card.id}`);
        return false;
      }
      return true;
    });
    for (const card of doc.asset_cards) {
      if (Array.isArray(card.evolutionStages)) {
        const prevEvoLen = card.evolutionStages.length;
        card.evolutionStages = card.evolutionStages.filter((stage: any) => {
          const fromCh = readLegacyField(
            stage,
            'effectiveFromChapterId',
            'fromChapterId',
            'chapterId',
            'episodeId',
            'fromEpisodeId',
          );
          if (matchSource(fromCh)) return false;
          if (matchSource(stage?.effectiveToChapterId)) {
            delete stage.effectiveToChapterId;
            updatedRefs.push(`asset_cards.${card.id}.evolutionStages.${stage.stageId ?? stage.id}`);
          }
          return true;
        });
        if (card.evolutionStages.length !== prevEvoLen) {
          updatedRefs.push(`asset_cards.${card.id}.evolutionStages`);
        }
      }
      if (Array.isArray(card.stages)) {
        const prevStageLen = card.stages.length;
        card.stages = card.stages.filter((stage: any) => {
          const fromCh = readLegacyField(
            stage,
            'effectiveFromChapterId',
            'fromChapterId',
            'chapterId',
            'episodeId',
            'fromEpisodeId',
          );
          return !matchSource(fromCh);
        });
        if (card.stages.length !== prevStageLen) {
          updatedRefs.push(`asset_cards.${card.id}.stages`);
        }
      }
    }
    if (doc.asset_cards.length !== beforeLen && doc.relationship_graph) {
      const validCardIds = new Set(doc.asset_cards.map((c: any) => c.id));
      const removedNodeIds = new Set<string>();
      if (Array.isArray(doc.relationship_graph.nodes)) {
        doc.relationship_graph.nodes = doc.relationship_graph.nodes.filter((n: any) => {
          if (n.assetCardId && !validCardIds.has(n.assetCardId)) {
            removedNodeIds.add(n.id);
            return false;
          }
          return true;
        });
      }
      if (removedNodeIds.size > 0 && Array.isArray(doc.relationship_graph.edges)) {
        doc.relationship_graph.edges = doc.relationship_graph.edges.filter(
          (e: any) => !removedNodeIds.has(e.from) && !removedNodeIds.has(e.to),
        );
      }
    }
  }

  if (doc.promise_registry) {
    const origPromisesById = new Map<string, any>(
      Array.isArray(originalDoc?.promise_registry?.promises)
        ? originalDoc.promise_registry.promises.map((p: any) => [String(p.id), p])
        : [],
    );
    const origBeats = Array.isArray(originalDoc?.promise_registry?.beats)
      ? originalDoc.promise_registry.beats
      : [];

    if (Array.isArray(doc.promise_registry.promises)) {
      const beforeP = doc.promise_registry.promises.length;
      doc.promise_registry.promises = doc.promise_registry.promises.filter((pr: any) => {
        const origPr = origPromisesById.get(String(pr.id));
        const plantedIn =
          readLegacyField(
            pr,
            'plantedChapter',
            'createdInChapter',
            'sourceChapterId',
            'plant_ref',
            'plantedEpisodeId',
          ) ??
          readLegacyField(
            origPr,
            'plantedChapter',
            'createdInChapter',
            'sourceChapterId',
            'plant_ref',
            'plantedEpisodeId',
          );
        const onlyPlantedInThisChapterViaBeat =
          pr?.source_type === 'emergent' &&
          origBeats.some(
            (b: any) =>
              b?.promiseId === pr.id &&
              b?.kind === 'plant' &&
              (matchSource(b?.sceneRef) || matchSource(b?.episodeId)),
          );
        const onlyFromRolledBackRefs =
          Array.isArray(pr?.sourceRefs) &&
          pr.sourceRefs.length > 0 &&
          pr.sourceRefs.every((r: any) =>
            typeof r === 'string' ? matchSource(r) : matchSource(r?.sourceId),
          );
        if (matchSource(plantedIn) || onlyPlantedInThisChapterViaBeat || onlyFromRolledBackRefs) {
          removedRefs.push(`promise_registry.promises.${pr.id}`);
          return false;
        }
        const resolvedIn =
          readLegacyField(pr, 'resolvedChapter', 'resolve_ref', 'resolvedEpisodeId') ??
          readLegacyField(origPr, 'resolvedChapter', 'resolve_ref', 'resolvedEpisodeId');
        if (matchSource(resolvedIn)) {
          delete pr.resolvedChapter;
          delete pr.resolve_ref;
          delete pr.resolvedEpisodeId;
          if (Array.isArray(pr.legacyFields)) {
            pr.legacyFields = pr.legacyFields.filter(
              (lf: any) =>
                lf?.path !== '/resolvedChapter' &&
                lf?.path !== '/resolve_ref' &&
                lf?.path !== '/resolvedEpisodeId',
            );
          }
          if (pr.status === 'resolved' || pr.status === 'fulfilled') {
            pr.status = 'open';
          }
          if (!updatedRefs.includes(`promise_registry.promises.${pr.id}.resolvedChapter`)) {
            updatedRefs.push(`promise_registry.promises.${pr.id}.resolvedChapter`);
          }
        }
        return true;
      });
      const activeIds = new Set(doc.promise_registry.promises.map((p: any) => p.id));
      for (const key of ['beats', 'arrangements', 'occurrences'] as const) {
        if (Array.isArray(doc.promise_registry[key])) {
          doc.promise_registry[key] = doc.promise_registry[key].filter(
            (item: any) =>
              activeIds.has(item.promiseId) &&
              !matchSource(item.sceneRef) &&
              !matchSource(item.episodeId),
          );
        }
      }
      void beforeP;
    }
  }

  if (keepEpisodeOutline && Array.isArray(doc.episode_outlines)) {
    for (const ep of doc.episode_outlines) {
      if (episodeIds.has(ep.id)) {
        if ('status' in ep && ep.status !== 'planned') {
          ep.status = 'planned';
          updatedRefs.push(`episode_outlines.${ep.id}.status`);
        }
        if ('writtenChapterId' in ep) {
          delete ep.writtenChapterId;
          updatedRefs.push(`episode_outlines.${ep.id}.writtenChapterId`);
        }
      }
    }
  }
}
